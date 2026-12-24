/**
 * Persistent storage for AI-authored IdlePlans (`<stateDir>/idle-plans.json`).
 *
 * Allows Worker-designed idle plans (including ad-hoc script behaviors and
 * references to persisted custom tools) to survive restarts and be reloaded,
 * inspected, or refined in future sessions.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AgentError, CODES } from '../errors.js';

const PLAN_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

export function normalizePlanName(raw, fallback = null) {
  const clean = String(raw || '').trim();
  if (!clean) return fallback;
  const slug = clean.replace(/[^a-zA-Z0-9_.-]+/g, '_').replace(/^[^a-zA-Z0-9]+/, '').slice(0, 64);
  if (!slug || !PLAN_NAME_RE.test(slug)) {
    throw new AgentError(CODES.INVALID_ARGS, `Invalid idle plan name "${raw}". Use 1-64 alphanumeric, "_", ".", or "-" characters.`);
  }
  return slug;
}

export class IdlePlanStore {
  constructor(file = null, { logger = null } = {}) {
    this.file = file;
    this.logger = logger;
    this.plans = new Map();
    this.lastActiveName = null;
    this._load();
  }

  _load() {
    if (!this.file || !existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      const list = Array.isArray(raw?.plans) ? raw.plans : [];
      for (const item of list) {
        const name = item?.name || item?.id;
        if (!name || !Array.isArray(item?.activities) || !item.activities.length) continue;
        this.plans.set(String(name), item);
      }
      if (raw?.lastActiveName && this.plans.has(String(raw.lastActiveName))) {
        this.lastActiveName = String(raw.lastActiveName);
      }
    } catch {
      /* ignore corrupt store */
    }
  }

  _save() {
    if (!this.file) return;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const payload = {
        version: 1,
        updatedAt: new Date().toISOString(),
        lastActiveName: this.lastActiveName,
        plans: [...this.plans.values()],
      };
      const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      renameSync(tmp, this.file);
    } catch (e) {
      this.logger?.warn?.('failed to persist idle plans', e.message);
    }
  }

  save(plan, { name = null, markActive = true } = {}) {
    const key = normalizePlanName(name || plan?.name || plan?.id, `plan-${Date.now().toString(36)}`);
    const existing = this.plans.get(key);
    const now = new Date().toISOString();
    const record = {
      ...structuredClone(plan),
      name: key,
      id: plan?.id || key,
      createdAt: existing?.createdAt || plan?.createdAt || now,
      updatedAt: now,
    };
    this.plans.set(key, record);
    if (markActive) this.lastActiveName = key;
    this._save();
    return structuredClone(record);
  }

  get(nameOrId) {
    const key = String(nameOrId || '').trim();
    if (!key) return null;
    const exact = this.plans.get(key);
    if (exact) return structuredClone(exact);
    for (const item of this.plans.values()) {
      if (item.id === key) return structuredClone(item);
    }
    return null;
  }

  getLastActive() {
    if (!this.lastActiveName) return null;
    return this.get(this.lastActiveName);
  }

  list() {
    return [...this.plans.values()]
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .map((p) => ({
        name: p.name,
        id: p.id,
        summary: p.summary,
        activities: p.activities.map((a) => a.behavior),
        updatedAt: p.updatedAt,
        active: p.name === this.lastActiveName,
      }));
  }

  delete(nameOrId) {
    const key = String(nameOrId || '').trim();
    if (!key) return false;
    let removed = this.plans.delete(key);
    if (!removed) {
      for (const [k, item] of this.plans.entries()) {
        if (item.id === key) {
          this.plans.delete(k);
          removed = true;
          if (this.lastActiveName === k) this.lastActiveName = null;
          break;
        }
      }
    } else if (this.lastActiveName === key) {
      this.lastActiveName = null;
    }
    if (removed) this._save();
    return removed;
  }
}
