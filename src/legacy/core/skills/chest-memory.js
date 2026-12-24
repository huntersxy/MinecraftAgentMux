/**
 * Persistent Chest / Container Memory store shared across Mineflayer and
 * HeadlessMC modes.
 *
 * Records observed contents of chests, barrels, shulker boxes, and furnaces
 * keyed by server (`host:port`), dimension, and block coordinate `x,y,z`, so
 * smart shortcuts (`mc_craft`, `mc_container`, `mc_smelt`) can instantly check
 * known nearby supplies without re-opening every chest on every call.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeItemName } from '../smelting-data.js';

function normKey(s) {
  return String(s || '').trim().toLowerCase().replace(/^minecraft:/, '');
}

export function posKey(pos) {
  return `${Math.floor(Number(pos.x))},${Math.floor(Number(pos.y))},${Math.floor(Number(pos.z))}`;
}

export class ChestMemory {
  constructor(filePath) {
    this.filePath = filePath || null;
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

  _bucket(serverKey, dimension = 'overworld', worldId, create = false) {
    const sk = normKey(serverKey || 'default') + (worldId ? '|save:' + encodeURIComponent(worldId) : '');
    const dk = normKey(dimension || 'overworld');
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

  record({ serverKey, dimension = 'overworld', worldId, pos, block = 'chest', title = null, items = [] }) {
    const bucket = this._bucket(serverKey, dimension, worldId, true);
    const key = posKey(pos);
    const counts = {};
    const cleanItems = [];
    for (const it of items || []) {
      if (!it || !it.name) continue;
      const name = normalizeItemName(it.name);
      const count = Number(it.count) || 0;
      if (count <= 0) continue;
      cleanItems.push({ slot: it.slot ?? it.index ?? null, name, count, ...(it.displayName ? { displayName: it.displayName } : {}) });
      counts[name] = (counts[name] || 0) + count;
    }
    const entry = {
      scope: { serverKey, dimension, ...(worldId && { worldId }) },
      pos: { x: Math.floor(Number(pos.x)), y: Math.floor(Number(pos.y)), z: Math.floor(Number(pos.z)) },
      block: normalizeItemName(block || 'chest'),
      title: title || null,
      items: cleanItems,
      counts,
      totalItems: cleanItems.reduce((s, it) => s + it.count, 0),
      lastInspectedAt: new Date().toISOString(),
    };
    bucket[key] = entry;
    this._save();
    return entry;
  }

  get({ serverKey, dimension = 'overworld', worldId, pos }) {
    const bucket = this._bucket(serverKey, dimension, worldId, false);
    if (!bucket) return null;
    return bucket[posKey(pos)] || null;
  }

  remove({ serverKey, dimension = 'overworld', worldId, pos }) {
    const bucket = this._bucket(serverKey, dimension, worldId, false);
    if (!bucket) return false;
    const key = posKey(pos);
    if (!bucket[key]) return false;
    delete bucket[key];
    this._save();
    return true;
  }

  listNearby({ serverKey, dimension = 'overworld', worldId, origin, radius = 32 } = {}) {
    const bucket = this._bucket(serverKey, dimension, worldId, false);
    if (!bucket) return [];
    const out = [];
    for (const entry of Object.values(bucket)) {
      const dist = origin
        ? Math.round(Math.hypot(entry.pos.x - origin.x, entry.pos.y - origin.y, entry.pos.z - origin.z) * 100) / 100
        : null;
      if (dist !== null && radius !== null && dist > radius) continue;
      const ageMs = entry.lastInspectedAt ? Math.max(0, Date.now() - Date.parse(entry.lastInspectedAt)) : null;
      out.push({ ...entry, distance: dist, ageMs });
    }
    out.sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0));
    return out;
  }

  findItem({ serverKey, dimension = 'overworld', worldId, item, origin = null, radius = 32 } = {}) {
    const wanted = normalizeItemName(item);
    const nearby = this.listNearby({ serverKey, dimension, worldId, origin, radius });
    const matches = [];
    let totalCount = 0;
    for (const entry of nearby) {
      const count = entry.counts?.[wanted] || 0;
      if (count > 0) {
        totalCount += count;
        matches.push({
          pos: entry.pos,
          block: entry.block,
          title: entry.title,
          count,
          distance: entry.distance,
          ageMs: entry.ageMs,
          lastInspectedAt: entry.lastInspectedAt,
        });
      }
    }
    return { item: wanted, totalCount, matches };
  }
}
