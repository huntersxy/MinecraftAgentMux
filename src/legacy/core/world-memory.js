/**
 * Small, scoped and human-readable world memory.
 *
 * Memory is deliberately separate from the action queue. A queue is short-lived
 * execution state, while this store keeps facts that are useful after a
 * reconnect, such as a home entrance, a farm location or a known danger.
 */
import { AgentError, CODES } from './errors.js';
import { normalizeScope, scopeKey, scopeFromAgent } from './memory/scope.js';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { stripMinecraftNamespace } from './block-taxonomy.js';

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
    return scopeFromAgent(agent, state);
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
    this._pruneExpired(false);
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
    return clone({ ok: true, action: 'remember', scope: normalizeScope(bucket), entry });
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
    return { ok: true, action: 'recall', scope: normalizeScope(bucket), count: list.length, entries: clone(list) };
  }

  forget({ scope, key, category } = {}) {
    if (typeof key !== 'string' || !key.trim()) throw new AgentError(CODES.INVALID_ARGS, 'forget requires a non-empty key');
    return this._remove(scope, (entry) => entry.key === key && (!category || entry.category === category));
  }

  _remove(scope, matches) {
    const bucket = this._scope(scope, false);
    if (!bucket) return { ok: true, action: 'forget', removed: 0 };
    let removed = 0;
    for (const [entryKey, entry] of Object.entries(bucket.entries || {})) {
      if (matches(entry)) {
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
      scope: normalizeScope(s),
      ...entry,
    })));
    entries.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return { ok: true, version: this.data.version, scopes: scopes.length, count: entries.length, entries: clone(entries.slice(0, Math.max(1, Math.min(500, Number(limit) || 200)))) };
  }

  pruneExpired() {
    return this._pruneExpired(false);
  }

  summary(filter = null) {
    this._pruneExpired(false);
    let count = 0;
    let scopes = 0;
    for (const scope of Object.values(this.data.scopes || {})) {
      if (filter && scopeKey(filter) !== scopeKey(scope)) continue;
      scopes++;
      count += Object.keys(scope.entries || {}).length;
    }
    return { file: this.file, version: this.data.version, scopes, entries: count };
  }

  rememberPlacement({ scope, blockName, pos, kind = 'station', note = null } = {}) {
    const name = stripMinecraftNamespace(blockName);
    if (!name || !pos || ![pos.x, pos.y, pos.z].every((n) => Number.isFinite(Number(n)))) return null;
    const p = { x: Math.floor(Number(pos.x)), y: Math.floor(Number(pos.y)), z: Math.floor(Number(pos.z)) };
    const key = `${kind}:${name}@${p.x},${p.y},${p.z}`;
    return this.remember({
      scope,
      key,
      category: kind,
      pos: p,
      value: { name, pos: p, kind },
      note: note || `Placed ${name} at (${p.x},${p.y},${p.z})`,
    });
  }

  forgetPlacementAt({ scope, pos, blockName = null } = {}) {
    if (!pos || ![pos.x, pos.y, pos.z].every((n) => Number.isFinite(Number(n)))) return { ok: false, removed: 0 };
    const p = { x: Math.floor(Number(pos.x)), y: Math.floor(Number(pos.y)), z: Math.floor(Number(pos.z)) };
    const targetName = blockName ? stripMinecraftNamespace(blockName) : null;
    const bucket = this._scope(scope, false);
    if (!bucket) return { ok: false, removed: 0 };
    let removed = 0;
    for (const [k, entry] of Object.entries(bucket.entries || {})) {
      if (entry.category !== 'station' && entry.category !== 'placed') continue;
      if (!entry.pos) continue;
      if (Math.floor(entry.pos.x) === p.x && Math.floor(entry.pos.y) === p.y && Math.floor(entry.pos.z) === p.z) {
        if (!targetName || stripMinecraftNamespace(entry.value?.name) === targetName) {
          delete bucket.entries[k];
          removed++;
        }
      }
    }
    if (removed) this._write();
    return { ok: removed > 0, removed };
  }

  findPlacements({ scope, names = null, near = null, maxDistance = 64, category = 'station', limit = 32 } = {}) {
    this._pruneExpired();
    const bucket = this._scope(scope, false);
    if (!bucket) return [];
    const wanted = names ? new Set((Array.isArray(names) ? names : [names]).map(stripMinecraftNamespace).filter(Boolean)) : null;
    const origin = near && [near.x, near.y, near.z].every((n) => Number.isFinite(Number(n)))
      ? { x: Number(near.x), y: Number(near.y), z: Number(near.z) }
      : null;
    const out = [];
    for (const entry of Object.values(bucket.entries || {})) {
      if (category && entry.category !== category) continue;
      const name = stripMinecraftNamespace(entry.value?.name || '');
      if (wanted && wanted.size && !wanted.has(name)) continue;
      const pos = entry.pos || entry.value?.pos;
      if (!pos) continue;
      const dist = origin ? Math.hypot(pos.x - origin.x, pos.y - origin.y, pos.z - origin.z) : 0;
      if (origin && Number.isFinite(maxDistance) && dist > maxDistance) continue;
      out.push({
        key: entry.key,
        name,
        x: Math.floor(pos.x),
        y: Math.floor(pos.y),
        z: Math.floor(pos.z),
        pos: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
        distance: Math.round(dist * 100) / 100,
        note: entry.note || null,
        updatedAt: entry.updatedAt,
        remembered: true,
      });
    }
    out.sort((a, b) => a.distance - b.distance || String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return out.slice(0, Math.max(1, Number(limit) || 32));
  }

  rememberStructure({ scope, name, kind = 'structure', bounds, margin = 6, origin = null, stations = [], note = null } = {}) {
    if (!bounds || !['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ'].every((k) => Number.isFinite(Number(bounds[k])))) {
      return null;
    }
    const b = {
      minX: Math.floor(Math.min(Number(bounds.minX), Number(bounds.maxX))),
      maxX: Math.floor(Math.max(Number(bounds.minX), Number(bounds.maxX))),
      minY: Math.floor(Math.min(Number(bounds.minY), Number(bounds.maxY))),
      maxY: Math.floor(Math.max(Number(bounds.minY), Number(bounds.maxY))),
      minZ: Math.floor(Math.min(Number(bounds.minZ), Number(bounds.maxZ))),
      maxZ: Math.floor(Math.max(Number(bounds.minZ), Number(bounds.maxZ))),
    };
    const center = origin && [origin.x, origin.y, origin.z].every((n) => Number.isFinite(Number(n)))
      ? { x: Math.floor(Number(origin.x)), y: Math.floor(Number(origin.y)), z: Math.floor(Number(origin.z)) }
      : { x: Math.floor((b.minX + b.maxX) / 2), y: b.minY, z: Math.floor((b.minZ + b.maxZ) / 2) };
    const safeMargin = Math.max(0, Math.min(32, Math.floor(Number(margin) || 6)));
    const label = String(name || `${kind}@${center.x},${center.y},${center.z}`).trim();
    const key = `structure:${label.toLowerCase().replace(/[^a-z0-9:_-]+/g, '_')}`;
    for (const st of stations || []) {
      if (st?.name && st?.pos) this.rememberPlacement({ scope, blockName: st.name, pos: st.pos, kind: 'station', note: `Inside ${label}` });
    }
    return this.remember({
      scope,
      key,
      category: 'structure',
      pos: center,
      value: { name: label, kind, bounds: b, margin: safeMargin, origin: center, stations: clone(stations || []) },
      note: note || `Protected ${kind} "${label}" (${b.minX}..${b.maxX}, ${b.minY}..${b.maxY}, ${b.minZ}..${b.maxZ}, margin=${safeMargin})`,
    });
  }

  findStructures({ scope, kind = null, limit = 64 } = {}) {
    this._pruneExpired();
    const bucket = this._scope(scope, false);
    if (!bucket) return [];
    const list = Object.values(bucket.entries || {})
      .filter((entry) => entry.category === 'structure' && entry.value?.bounds)
      .filter((entry) => !kind || entry.value?.kind === kind)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, Math.max(1, Number(limit) || 64));
    return clone(list.map((e) => ({ key: e.key, ...e.value, updatedAt: e.updatedAt })));
  }

  /* ------------------------------- routes ------------------------------- */

  rememberRoute({ scope, route } = {}) {
    if (!route || !route.id || !route.entrance) return null;
    const key = `route:${route.id}`;
    return this.remember({
      scope,
      key,
      category: 'route',
      pos: route.entrance,
      value: clone(route),
      note: `${route.shape || 'route'} ${route.status || 'planned'} @ ${route.entrance.x},${route.entrance.y},${route.entrance.z}`,
    });
  }

  findRoutes({ scope, near = null, targetLevel = null, status = null, limit = 64 } = {}) {
    this._pruneExpired();
    const bucket = this._scope(scope, false);
    if (!bucket) return [];
    const origin = near && [near.x, near.y, near.z].every((n) => Number.isFinite(Number(n))) ? near : null;
    const list = [];
    for (const entry of Object.values(bucket.entries || {})) {
      if (entry.category !== 'route' || !entry.value) continue;
      const route = entry.value;
      if (status && route.status !== status) continue;
      if (targetLevel !== null && Number.isFinite(Number(targetLevel)) && Math.abs(Number(route.targetLevel) - Number(targetLevel)) > 1) continue;
      const distance = origin && route.entrance
        ? Math.hypot(route.entrance.x - origin.x, route.entrance.y - origin.y, route.entrance.z - origin.z)
        : 0;
      list.push({ ...clone(route), key: entry.key, updatedAt: entry.updatedAt, distance: Math.round(distance * 100) / 100 });
    }
    list.sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return list.slice(0, Math.max(1, Math.min(256, Number(limit) || 64)));
  }

  updateRouteProgress({ scope, id, patch = {} } = {}) {
    if (!id) return null;
    const bucket = this._scope(scope, false);
    if (!bucket) return null;
    const entry = bucket.entries[`route:${id}`];
    if (!entry || entry.category !== 'route') return null;
    const next = { ...(entry.value || {}), ...clone(patch), id };
    this.rememberRoute({ scope, route: next });
    return clone(next);
  }

  forgetRoute({ scope, id } = {}) {
    if (!id) return { ok: false, removed: false };
    const key = `route:${id}`;
    const bucket = this._scope(scope, false);
    const existed = Boolean(bucket?.entries?.[key]);
    if (existed) {
      delete bucket.entries[key];
      this._write();
    }
    return { ok: existed, removed: existed, id };
  }

  isProtectedByRoute({ scope, pos, includeClearance = true, excludeRouteId = null } = {}) {
    if (!pos || ![pos.x, pos.y, pos.z].every((n) => Number.isFinite(Number(n)))) return { protected: false };
    const bucket = this._scope(scope, false);
    if (!bucket) return { protected: false };
    const p = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
    for (const entry of Object.values(bucket.entries || {})) {
      if (entry.category !== 'route' || !entry.value) continue;
      const route = entry.value;
      if (excludeRouteId && route.id === excludeRouteId) continue;
      const steps = Array.isArray(route.steps) ? route.steps : [];
      const completedSteps = route.status === 'complete'
        ? steps.length
        : Math.max(0, Math.min(steps.length, Number(route.completedSteps) || 0));
      if (completedSteps <= 0) continue;
      const headroom = Number(route.headroom || 3);
      for (let i = 0; i < completedSteps; i++) {
        const step = steps[i];
        if (!step) continue;
        // Floors / centre pillars and the open corridor of completed treads
        // are protected.  Planned-but-unbuilt treads must never create ghost
        // protected zones.
        const preserve = Array.isArray(step.preserve) ? step.preserve : [];
        if (preserve.some((c) => Math.floor(c.x) === p.x && Math.floor(c.y) === p.y && Math.floor(c.z) === p.z)) {
          return { protected: true, routeId: route.id, reason: 'route-floor-or-pillar' };
        }
        if (includeClearance && step.stand && p.x === Math.floor(step.stand.x) && p.z === Math.floor(step.stand.z)
          && p.y >= Math.floor(step.stand.y) && p.y < Math.floor(step.stand.y) + headroom) {
          return { protected: true, routeId: route.id, reason: 'route-corridor' };
        }
      }
    }
    return { protected: false };
  }

  /**
   * Check whether a coordinate falls inside any remembered structure's
   * protection envelope (horizontal bounding box expanded by `margin`, and
   * extending downward beneath the floor so mining never digs shafts under a house).
   */
  isProtectedFromMining({ scope, pos, defaultMargin = 6, depthBelow = 24 } = {}) {
    if (!pos || ![pos.x, pos.y, pos.z].every((n) => Number.isFinite(Number(n)))) return { protected: false };
    const x = Math.floor(Number(pos.x));
    const y = Math.floor(Number(pos.y));
    const z = Math.floor(Number(pos.z));
    const structures = this.findStructures({ scope, limit: 128 });
    for (const s of structures) {
      const b = s.bounds;
      if (!b) continue;
      const m = Number.isFinite(Number(s.margin)) ? Number(s.margin) : defaultMargin;
      if (x >= b.minX - m && x <= b.maxX + m
        && z >= b.minZ - m && z <= b.maxZ + m
        && y >= b.minY - depthBelow && y <= b.maxY + Math.max(4, Math.ceil(m / 2))) {
        return { protected: true, zone: s };
      }
    }
    return { protected: false };
  }

  recordSurveySector({ scope, pos, radius = 64, sectorSize = 32, ttlMs = 7 * 24 * 3600 * 1000 } = {}) {
    if (!pos || !Number.isFinite(Number(pos.x)) || !Number.isFinite(Number(pos.z))) return null;
    const size = Math.max(16, Math.floor(Number(sectorSize) || 32));
    const sx = Math.floor(Number(pos.x) / size);
    const sz = Math.floor(Number(pos.z) / size);
    const key = `survey:${size}:${sx},${sz}`;
    return this.remember({
      scope,
      key,
      category: 'survey_sector',
      value: { sx, sz, sectorSize: size, radius: Number(radius) || 64 },
      pos: { x: sx * size + size / 2, y: Number.isFinite(Number(pos.y)) ? Number(pos.y) : 64, z: sz * size + size / 2 },
      ttlMs,
    });
  }

  listSurveySectors({ scope, limit = 256 } = {}) {
    const res = this.recall({ scope, category: 'survey_sector', limit });
    return (res.entries || []).map((entry) => ({
      key: entry.key,
      sx: entry.value?.sx,
      sz: entry.value?.sz,
      sectorSize: entry.value?.sectorSize || 32,
      radius: entry.value?.radius || 64,
      updatedAt: entry.updatedAt,
    })).filter((s) => Number.isInteger(s.sx) && Number.isInteger(s.sz));
  }

  async handle(args = {}, scope = {}) {
    const action = String(args.action || 'recall').toLowerCase();
    if (action === 'remember' || action === 'save') return this.remember({ ...args, scope });
    if (action === 'recall' || action === 'get' || action === 'list') return this.recall({ ...args, scope });
    if (action === 'forget' || action === 'delete') return this.forget({ ...args, scope });
    if (action === 'clear_world') {
      if (!scope?.serverKey || !scope.dimension || args.confirm !== true || args.allScopes) {
        throw new AgentError(CODES.INVALID_ARGS, 'clear_world requires confirm=true and a single current scope');
      }
      if (args.category !== undefined && (typeof args.category !== 'string' || !args.category.trim())) {
        throw new AgentError(CODES.INVALID_ARGS, 'Expected a non-empty category');
      }
      return { ...this._remove(scope, (entry) => !args.category || entry.category === args.category), action, scope };
    }
    if (action === 'snapshot') return this.snapshot({ scope: args.allScopes === true ? null : scope, limit: args.limit });
    if (action === 'stations' || action === 'placements') {
      const items = this.findPlacements({
        scope,
        names: args.names || args.name || args.query || null,
        near: args.position || args.pos || null,
        maxDistance: args.radius ?? 128,
        limit: args.limit ?? 50,
      });
      return { ok: true, action: 'stations', scope: normalizeScope(scope), count: items.length, stations: items };
    }
    if (action === 'structures' || action === 'zones') {
      const structures = this.findStructures({ scope, kind: args.kind || null, limit: args.limit ?? 50 });
      return { ok: true, action: 'structures', scope: normalizeScope(scope), count: structures.length, structures };
    }
    if (action === 'is_protected') {
      const res = this.isProtectedFromMining({ scope, pos: args.position || args.pos, defaultMargin: args.margin ?? 6 });
      return { ok: true, action: 'is_protected', scope: normalizeScope(scope), ...res };
    }
    throw new Error(`Unknown memory action "${args.action}". Supported: remember, recall, forget, snapshot, stations, structures, is_protected`);
  }
}
