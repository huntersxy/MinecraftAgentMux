/**
 * Session-local semantic properties from the compat bridge's wire state table.
 * A block state ID is immutable within a connected registry. Do not infer
 * properties from display names, default states, model geometry or coordinates.
 * Physics only performs synchronous cache lookups; HTTP batches run off-tick.
 */
import { isRecord } from './util.ts';

type Properties = Readonly<Record<string, string>>;
interface StateEntry {
  readonly name: string;
  readonly properties: Properties | null;
}
const MAX_CACHE = 4096;
const MAX_PENDING = 256;
const MAX_BATCH = 64;
const BATCH_DELAY_MS = 100;
const ERROR_BACKOFF_MS = 15_000;

function isModdedName(name: string): boolean {
  return name.includes(':') && !name.startsWith('minecraft:');
}

export class CompatBlockStateCache {
  private readonly cache = new Map<number, StateEntry>();
  private readonly pending = new Map<number, string>();
  private readonly active = new Set<number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<void> | null = null;
  private controller: AbortController | null = null;
  private retryAt = 0;
  private closed = false;

  private readonly bridgeOrigin: string;

  constructor(bridgeOrigin: string) { this.bridgeOrigin = bridgeOrigin; }

  lookup(stateId: number, name: string, queue = false): Properties | null {
    if (this.closed || !Number.isInteger(stateId) || stateId <= 0 || !isModdedName(name)) return null;
    const cached = this.cache.get(stateId);
    if (cached) return cached.name === name ? cached.properties : null;
    if (!queue || Date.now() < this.retryAt || this.active.has(stateId) || this.pending.has(stateId)) return null;
    if (this.pending.size < MAX_PENDING) {
      this.pending.set(stateId, name);
      this.schedule();
    }
    return null;
  }

  /** Prioritize explicit read/action results in one bounded batch. */
  async ensure(stateId: number, name: string): Promise<void> {
    await this.ensureMany([{ stateId, name }]);
  }

  async ensureMany(entries: readonly { stateId: number; name: string }[]): Promise<void> {
    if (this.closed || Date.now() < this.retryAt) return;
    const priority = new Set<number>();
    for (const { stateId, name } of entries) {
      if (priority.size >= MAX_BATCH) break;
      if (!Number.isInteger(stateId) || stateId <= 0 || !isModdedName(name) || this.cache.has(stateId)) continue;
      priority.add(stateId);
      if (this.active.has(stateId)) continue;
      if (!this.pending.has(stateId) && this.pending.size >= MAX_PENDING) {
        const oldest = this.pending.keys().next().value;
        if (oldest !== undefined) this.pending.delete(oldest);
      }
      this.pending.delete(stateId);
      this.pending.set(stateId, name);
    }
    if (priority.size === 0) return;
    if (this.inflight) await this.inflight;
    if ([...priority].some((id) => this.pending.has(id))) await this.flush(priority);
  }

  private schedule(): void {
    if (this.closed || this.timer || this.inflight || this.pending.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, Math.max(BATCH_DELAY_MS, this.retryAt - Date.now()));
    this.timer.unref();
  }

  private async flush(priority?: ReadonlySet<number>): Promise<void> {
    if (this.closed || this.pending.size === 0 || Date.now() < this.retryAt) return;
    if (this.inflight) return this.inflight;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const batch = new Map<number, string>();
    for (const id of priority ?? []) {
      const name = this.pending.get(id);
      if (name !== undefined) batch.set(id, name);
    }
    for (const [id, name] of this.pending) {
      if (batch.size >= MAX_BATCH) break;
      batch.set(id, name);
    }
    for (const id of batch.keys()) {
      this.pending.delete(id);
      this.active.add(id);
    }
    this.inflight = this.resolve(batch);
    try {
      await this.inflight;
    } finally {
      for (const id of batch.keys()) this.active.delete(id);
      this.inflight = null;
      this.schedule();
    }
  }

  private async resolve(batch: ReadonlyMap<number, string>): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    const timer = setTimeout(() => { controller.abort(); }, 1800);
    try {
      const res = await fetch(`${this.bridgeOrigin}/assets/v1/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stateIds: [...batch.keys()], includePng: false }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error('compat state resolver unavailable');
      const payload: unknown = await res.json();
      if (!isRecord(payload) || payload['ok'] !== true || !isRecord(payload['states'])) {
        throw new Error('invalid compat state resolver response');
      }
      if (this.closed) return;
      for (const [id, name] of batch) {
        const raw = payload['states'][String(id)];
        const valid = isRecord(raw) && raw['block'] === name;
        const values = valid && isRecord(raw['properties']) ? raw['properties'] : {};
        const properties = valid && Object.values(values).every((v) => typeof v === 'string')
          ? Object.freeze(Object.fromEntries(Object.entries(values).map(([k, v]) => [k, String(v)])))
          : null;
        if (this.cache.size >= MAX_CACHE) {
          const oldest = this.cache.keys().next().value;
          if (oldest !== undefined) this.cache.delete(oldest);
        }
        this.cache.set(id, { name, properties });
      }
    } catch {
      if (!this.closed) {
        this.retryAt = Date.now() + ERROR_BACKOFF_MS;
        this.pending.clear();
      }
    } finally {
      clearTimeout(timer);
      this.controller = null;
    }
  }

  dispose(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.controller?.abort();
    this.cache.clear();
    this.pending.clear();
  }
}
