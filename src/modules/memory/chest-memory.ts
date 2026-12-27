/**
 * Persistent Chest / Container Memory store persisted through the async
 * `MemoryRepository`.
 *
 * Records observed contents of chests, barrels, shulker boxes, and furnaces
 * keyed by scope (`serverKey`/`dimension`/`worldId`) and block coordinate
 * `x,y,z`, so smart shortcuts can instantly check known nearby supplies
 * without re-opening every chest on every call.
 */
import type { ClockPort } from '../../ports/platform.ts';
import { normalizeItemName } from '../knowledge/index.ts';
import type { MemoryRepository } from './repository.ts';
import { normalizeScope, scopeKey } from './scope.ts';
import type { ChestBucketEntry, ChestItemRecord, ChestRecord, MemoryScope, Vec3 } from './types.ts';
import {
  asArray,
  cloneValue,
  isRecord,
  pickText,
  toVec3,
  truthyText,
} from './deps.ts';

export interface ChestMemoryOptions {
  clock: ClockPort;
}

export interface ChestScopeInput {
  serverKey?: string | undefined;
  dimension?: string | undefined;
  worldId?: string | undefined;
}

export interface ChestRecordInput extends ChestScopeInput {
  pos?: unknown;
  block?: unknown;
  title?: unknown;
  items?: unknown;
}

export interface ChestLookupInput extends ChestScopeInput {
  pos?: unknown;
}

export interface ListNearbyQuery extends ChestScopeInput {
  origin?: unknown;
  radius?: unknown;
}

export interface FindItemQuery extends ListNearbyQuery {
  item?: unknown;
}

export interface ChestMatch {
  pos: Vec3;
  block: string;
  title: string | null;
  count: number;
  distance: number | null;
  ageMs: number | null;
  lastInspectedAt: string;
}

export interface FindItemResult {
  item: string;
  totalCount: number;
  matches: ChestMatch[];
}

export function posKey(pos: unknown): string {
  const p = isRecord(pos) ? pos : {};
  return `${String(Math.floor(Number(p['x'])))},${String(Math.floor(Number(p['y'])))}`
    + `,${String(Math.floor(Number(p['z'])))}`;
}

function chestScope(input: ChestScopeInput): MemoryScope {
  return normalizeScope({
    serverKey: pickText(input.serverKey, 'local'),
    dimension: pickText(input.dimension, 'overworld'),
    ...(input.worldId ? { worldId: input.worldId } : {}),
  });
}

function cleanItems(rawItems: unknown): { items: ChestItemRecord[]; counts: Record<string, number>; totalItems: number } {
  const items: ChestItemRecord[] = [];
  const counts: Record<string, number> = {};
  for (const raw of asArray(rawItems)) {
    if (!isRecord(raw)) continue;
    const rawName = raw['name'];
    if (!rawName) continue;
    const name = normalizeItemName(rawName);
    const count = Number(raw['count']) || 0;
    if (count <= 0) continue;
    const rawSlot = raw['slot'] ?? raw['index'] ?? null;
    const slot = typeof rawSlot === 'number' && Number.isFinite(rawSlot) ? rawSlot : null;
    const rawDisplay = raw['displayName'];
    const item: ChestItemRecord = {
      slot,
      name,
      count,
      ...(rawDisplay ? { displayName: truthyText(rawDisplay) } : {}),
    };
    items.push(item);
    counts[name] = (counts[name] ?? 0) + count;
  }
  const totalItems = items.reduce((sum, item) => sum + item.count, 0);
  return { items, counts, totalItems };
}

export class ChestMemory {
  private readonly repository: MemoryRepository;
  private readonly clock: ClockPort;

  constructor(repository: MemoryRepository, options: ChestMemoryOptions) {
    this.repository = repository;
    this.clock = options.clock;
  }

  async record(input: ChestRecordInput = {}): Promise<ChestRecord> {
    const scope = chestScope(input);
    const pos = toVec3(input.pos);
    const floor = pos
      ? { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) }
      : { x: Math.floor(Number(isRecord(input.pos) ? input.pos['x'] : NaN)),
          y: Math.floor(Number(isRecord(input.pos) ? input.pos['y'] : NaN)),
          z: Math.floor(Number(isRecord(input.pos) ? input.pos['z'] : NaN)) };
    const cleaned = cleanItems(input.items);
    const entry: ChestRecord = {
      scope,
      pos: floor,
      block: normalizeItemName(pickText(input.block, 'chest')),
      title: truthyText(input.title) || null,
      items: cleaned.items,
      counts: cleaned.counts,
      totalItems: cleaned.totalItems,
      lastInspectedAt: this.clock.nowIso(),
    };
    await this.repository.upsertChest(scopeKey(scope), entry);
    return cloneValue(entry);
  }

  async get(input: ChestLookupInput = {}): Promise<ChestRecord | null> {
    const scope = chestScope(input);
    return this.repository.getChest(scopeKey(scope), posKey(input.pos));
  }

  async remove(input: ChestLookupInput = {}): Promise<boolean> {
    const scope = chestScope(input);
    return this.repository.deleteChest(scopeKey(scope), posKey(input.pos));
  }

  async listNearby(query: ListNearbyQuery = {}): Promise<ChestBucketEntry[]> {
    const scope = chestScope(query);
    const rows = await this.repository.listChests(scopeKey(scope));
    const origin = toVec3(query.origin);
    const radiusRaw = query.radius;
    const radius = radiusRaw === undefined ? 32 : radiusRaw === null ? null : Number(radiusRaw);
    const nowMs = this.clock.nowMs();
    const out: ChestBucketEntry[] = [];
    for (const entry of rows) {
      const dist = origin
        ? Math.round(Math.hypot(entry.pos.x - origin.x, entry.pos.y - origin.y, entry.pos.z - origin.z) * 100) / 100
        : null;
      if (dist !== null && radius !== null && Number.isFinite(radius) && dist > radius) continue;
      const ageMs = entry.lastInspectedAt ? Math.max(0, nowMs - Date.parse(entry.lastInspectedAt)) : null;
      out.push({ ...entry, distance: dist, ageMs });
    }
    out.sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0));
    return out;
  }

  async findItem(query: FindItemQuery = {}): Promise<FindItemResult> {
    const wanted = normalizeItemName(query.item);
    const nearby = await this.listNearby({
      serverKey: query.serverKey,
      dimension: query.dimension,
      worldId: query.worldId,
      origin: query.origin,
      radius: query.radius,
    });
    const matches: ChestMatch[] = [];
    let totalCount = 0;
    for (const entry of nearby) {
      const count = entry.counts[wanted] ?? 0;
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
