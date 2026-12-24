/**
 * Persistent plan store backed by an injected `IdlePlanRepositoryPort`.
 *
 * The legacy store synchronously read/wrote `<stateDir>/idle-plans.json` via
 * `node:fs`; the module version never touches the filesystem. Callers provide
 * a repository (for example an adapter backed by `FileStorePort` or
 * PostgreSQL), and tests can use `InMemoryIdlePlanRepository`.
 */
import { AgentError, CODES } from '../../shared/errors.ts';
import type { ClockPort, IdPort, LoggerPort } from '../../ports/platform.ts';
import type { IdlePlanRepositoryPort } from './ports.ts';
import {
  errorMessage,
  isRecord,
  toKey,
  toText,
} from './state.ts';
import type {
  IdleJsonRecord,
  IdlePlanRecord,
  IdlePlanStoreDocument,
  IdleSavedPlanInfo,
} from './types.ts';

const PLAN_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const PLAN_STORE_VERSION = 1;

export function normalizePlanName(raw: unknown, fallback: string): string;
export function normalizePlanName(raw: unknown, fallback?: null): string | null;
export function normalizePlanName(raw: unknown, fallback: string | null = null): string | null {
  const clean = toText(raw).trim();
  if (clean === '') return fallback;
  const slug = clean.replace(/[^a-zA-Z0-9_.-]+/g, '_').replace(/^[^a-zA-Z0-9]+/, '').slice(0, 64);
  if (slug === '' || !PLAN_NAME_RE.test(slug)) {
    throw new AgentError(
      CODES.INVALID_ARGS,
      `Invalid idle plan name "${clean}". Use 1-64 alphanumeric, "_", ".", or "-" characters.`,
    );
  }
  return slug;
}

/** In-memory repository (tests, ephemeral sessions). */
export class InMemoryIdlePlanRepository implements IdlePlanRepositoryPort {
  #document: unknown = null;

  loadDocument(): unknown {
    return this.#document === null ? null : structuredClone(this.#document);
  }

  saveDocument(document: IdlePlanStoreDocument): void {
    this.#document = structuredClone(document);
  }

  snapshot(): unknown {
    return this.loadDocument();
  }
}

export interface IdlePlanStoreDeps {
  readonly clock: ClockPort;
  readonly ids?: IdPort;
  readonly repository?: IdlePlanRepositoryPort;
  readonly logger?: LoggerPort;
  /** Initial document used only when no repository is provided. */
  readonly initialDocument?: unknown;
}

export interface IdleSavePlanOptions {
  readonly name?: string | null;
  readonly markActive?: boolean;
}

function activityNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  for (const item of raw) {
    const name = isRecord(item) ? toText(item['behavior']).trim() : toText(item).trim();
    if (name !== '') names.push(name);
  }
  return names;
}

export class IdlePlanStore {
  readonly #clock: ClockPort;
  readonly #ids: IdPort | undefined;
  readonly #logger: LoggerPort | undefined;
  readonly #repository: IdlePlanRepositoryPort;
  readonly #plans = new Map<string, IdlePlanRecord>();
  #lastActiveName: string | null = null;
  #loaded = false;
  #loading: Promise<void> | null = null;

  constructor(deps: IdlePlanStoreDeps) {
    this.#clock = deps.clock;
    this.#ids = deps.ids;
    this.#logger = deps.logger;
    this.#repository = deps.repository ?? new InMemoryIdlePlanRepository();
    if (deps.repository === undefined) {
      if (deps.initialDocument !== undefined) this.#applyDocument(deps.initialDocument);
      this.#loaded = true;
    }
  }

  /** Loads persisted plans exactly once. Corrupt documents are ignored. */
  ready(): Promise<void> {
    if (this.#loaded) return Promise.resolve();
    this.#loading ??= this.#loadFromRepository();
    return this.#loading;
  }

  async #loadFromRepository(): Promise<void> {
    try {
      const raw = await Promise.resolve(this.#repository.loadDocument());
      this.#applyDocument(raw);
    } catch (error) {
      this.#logger?.warn('failed to load idle plans', errorMessage(error));
    } finally {
      this.#loaded = true;
    }
  }

  #applyDocument(raw: unknown): void {
    if (!isRecord(raw)) return;
    const rawPlans = raw['plans'];
    const list: readonly unknown[] = Array.isArray(rawPlans) ? rawPlans : [];
    const loaded = new Map<string, IdlePlanRecord>();
    for (const item of list) {
      if (!isRecord(item)) continue;
      const name = toText(item['name']).trim() !== '' ? toText(item['name']).trim() : toText(item['id']).trim();
      const activities = item['activities'];
      if (name === '' || !Array.isArray(activities) || activities.length === 0) continue;
      const clone = structuredClone(item);
      loaded.set(name, {
        ...clone,
        name,
        id: toText(clone['id']).trim() || name,
        createdAt: toText(clone['createdAt']).trim() || toText(clone['updatedAt']).trim() || this.#clock.nowIso(),
        updatedAt: toText(clone['updatedAt']).trim() || this.#clock.nowIso(),
      });
    }
    this.#plans.clear();
    for (const [name, record] of loaded) this.#plans.set(name, record);
    const lastActive = toText(raw['lastActiveName']).trim();
    this.#lastActiveName = lastActive !== '' && loaded.has(lastActive) ? lastActive : null;
  }

  async #persist(): Promise<void> {
    const document: IdlePlanStoreDocument = {
      version: PLAN_STORE_VERSION,
      updatedAt: this.#clock.nowIso(),
      lastActiveName: this.#lastActiveName,
      plans: [...this.#plans.values()].map((plan) => structuredClone(plan)),
    };
    try {
      await Promise.resolve(this.#repository.saveDocument(document));
    } catch (error) {
      this.#logger?.warn('failed to persist idle plans', errorMessage(error));
    }
  }

  async save(plan: unknown, options: IdleSavePlanOptions = {}): Promise<IdlePlanRecord> {
    await this.ready();
    const source: IdleJsonRecord = isRecord(plan) ? structuredClone(plan) : {};
    const rawName = options.name ?? source['name'] ?? source['id'];
    const suffix = this.#ids ? `-${this.#ids.uuid().slice(0, 8)}` : '';
    const fallback = `plan-${this.#clock.nowMs().toString(36)}${suffix}`;
    const key = normalizePlanName(rawName, fallback);
    const existing = this.#plans.get(key);
    const now = this.#clock.nowIso();
    const record: IdlePlanRecord = {
      ...source,
      name: key,
      id: toText(source['id']).trim() || key,
      createdAt: toText(existing?.['createdAt']).trim() || toText(source['createdAt']).trim() || now,
      updatedAt: now,
    };
    this.#plans.set(key, record);
    if (options.markActive !== false) this.#lastActiveName = key;
    await this.#persist();
    return structuredClone(record);
  }

  async get(nameOrId: unknown): Promise<IdlePlanRecord | null> {
    await this.ready();
    const key = toText(nameOrId).trim();
    if (key === '') return null;
    const exact = this.#plans.get(key);
    if (exact) return structuredClone(exact);
    for (const item of this.#plans.values()) {
      if (item.id === key) return structuredClone(item);
    }
    return null;
  }

  async getLastActive(): Promise<IdlePlanRecord | null> {
    await this.ready();
    if (this.#lastActiveName === null) return null;
    const exact = this.#plans.get(this.#lastActiveName);
    return exact ? structuredClone(exact) : null;
  }

  async list(): Promise<IdleSavedPlanInfo[]> {
    await this.ready();
    return [...this.#plans.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((item) => ({
        name: item.name,
        id: item.id,
        summary: toText(item['summary']),
        activities: activityNames(item['activities']),
        updatedAt: item.updatedAt,
        active: item.name === this.#lastActiveName,
      }));
  }

  async delete(nameOrId: unknown): Promise<boolean> {
    await this.ready();
    const key = toText(nameOrId).trim();
    if (key === '') return false;
    let removed = this.#plans.delete(key);
    if (!removed) {
      for (const [planKey, item] of this.#plans.entries()) {
        if (item.id === key) {
          this.#plans.delete(planKey);
          removed = true;
          if (this.#lastActiveName === planKey) this.#lastActiveName = null;
          break;
        }
      }
    } else if (this.#lastActiveName === key) {
      this.#lastActiveName = null;
    }
    if (removed) await this.#persist();
    return removed;
  }
}

/** Convenience helper: returns the stored plan id or an empty string. */
export function planRecordId(record: unknown): string {
  return isRecord(record) ? toKey(record['id']) : '';
}
