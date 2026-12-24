/**
 * Persistent named waypoints store (modeled after Baritone `#wp`), shared
 * identically across Mineflayer and HeadlessMC modes.
 *
 * Stored under `run/state/waypoints.json` keyed by server (`host:port`) and
 * dimension (`overworld`, `the_nether`, `the_end`, ...). Entries may also
 * carry a worldId from the server join packet, so a freshly created save does
 * not silently inherit coordinates from an older save on the same port.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function normalizeKey(s) {
  return String(s || '').trim().toLowerCase();
}

export class WaypointStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = this._load();
  }

  _load() {
    try {
      if (this.filePath && existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {
      /* ignore corrupt file */
    }
    return { servers: {} };
  }

  _save() {
    if (!this.filePath) return;
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true });
      writeFileSync(this.filePath, JSON.stringify(this.data, null, 2));
    } catch {
      /* best effort */
    }
  }

  _bucket(serverKey, dimension = 'overworld', create = false) {
    const sk = normalizeKey(serverKey || 'default');
    const dk = normalizeKey(dimension || 'overworld').replace(/^minecraft:/, '');
    if (!this.data.servers) this.data.servers = {};
    if (!this.data.servers[sk]) {
      if (!create) return null;
      this.data.servers[sk] = {};
    }
    if (!this.data.servers[sk][dk]) {
      if (!create) return null;
      this.data.servers[sk][dk] = {};
    }
    return this.data.servers[sk][dk];
  }

  save({ serverKey, dimension = 'overworld', name, x, y, z, tag = 'user', note = null, worldId = null }) {
    const key = normalizeKey(name);
    if (!key) throw new Error('Waypoint name is required');
    const bucket = this._bucket(serverKey, dimension, true);
    const entry = {
      name: String(name).trim(),
      x: Math.floor(Number(x)),
      y: Math.floor(Number(y)),
      z: Math.floor(Number(z)),
      dimension: normalizeKey(dimension || 'overworld').replace(/^minecraft:/, ''),
      tag: String(tag || 'user'),
      ...(worldId ? { worldId: String(worldId) } : {}),
      ...(note ? { note: String(note) } : {}),
      savedAt: new Date().toISOString(),
    };
    // Keep legacy rows readable and preserve same-named waypoints in other saves.
    if (worldId && bucket[key]?.worldId === worldId) delete bucket[key];
    bucket[worldId ? JSON.stringify([String(worldId), key]) : key] = entry;
    this._save();
    return entry;
  }

  get({ serverKey, dimension = 'overworld', name, worldId, checkMismatch = false }) {
    const bucket = this._bucket(serverKey, dimension, false);
    const entries = Object.values(bucket || {}).filter((wp) => normalizeKey(wp.name) === normalizeKey(name));
    const match = entries.find((wp) => (wp.worldId || null) === (worldId || null));
    if (match) return match;
    if (checkMismatch || (worldId === undefined && entries.length === 1)) return entries[0] || null;
    return null;
  }

  list({ serverKey, dimension = null, worldId = null, tag = null } = {}) {
    const sk = normalizeKey(serverKey || 'default');
    const srv = this.data.servers?.[sk];
    if (!srv) return [];
    const dims = dimension ? [normalizeKey(dimension).replace(/^minecraft:/, '')] : Object.keys(srv);
    const out = [];
    for (const d of dims) {
      const bucket = srv[d];
      if (!bucket) continue;
      for (const wp of Object.values(bucket)) {
        if ((wp.worldId || null) !== worldId) continue;
        if (tag && normalizeKey(wp.tag) !== normalizeKey(tag)) continue;
        out.push(wp);
      }
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  delete({ serverKey, dimension = 'overworld', name, worldId = null }) {
    const bucket = this._bucket(serverKey, dimension, false);
    if (!bucket) return false;
    const key = Object.keys(bucket).find((k) => normalizeKey(bucket[k].name) === normalizeKey(name) &&
      (bucket[k].worldId || null) === worldId);
    if (!key) return false;
    delete bucket[key];
    this._save();
    return true;
  }
}
