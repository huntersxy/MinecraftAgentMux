/**
 * Small, scoped and human-readable world memory persisted through the async
 * `MemoryRepository` (PostgreSQL in production, in-memory fake in unit tests).
 *
 * Memory is deliberately separate from the action queue. A queue is short-lived
 * execution state, while this store keeps facts that are useful after a
 * reconnect, such as a home entrance, a farm location or a known danger.
 */
import type { ClockPort, IdPort } from '../../ports/platform.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import { stripMinecraftNamespace } from '../knowledge/index.ts';
import type { MemoryRepository } from './repository.ts';
import {
  extractRelatedModsFromValues,
  nextRevision,
  nextTimestampIso,
  worldLocalSyncKey,
  type KnowledgeSyncRepository,
  type ServerModContext,
} from './knowledge-scope.ts';
import { matchesScopeFamily, normalizeScope, sameScope, scopeKey } from './scope.ts';
import type { JsonRecord, MemoryScope, Vec3, WorldEntryRecord } from './types.ts';
import {
  asArray,
  cloneValue,
  isRecord,
  pickValue,
  toFiniteNumber,
  toText,
  toVec3,
  truthyText,
} from './deps.ts';

export interface WorldMemoryOptions {
  clock: ClockPort;
  ids: IdPort;
  maxEntries?: number;
  syncRepository?: KnowledgeSyncRepository;
  getModContext?: () => Partial<ServerModContext>;
}

export interface RememberOptions {
  scope?: Partial<MemoryScope> | null;
  key?: unknown;
  category?: unknown;
  value?: unknown;
  note?: unknown;
  pos?: unknown;
  ttlMs?: unknown;
}

export interface RememberResult extends JsonRecord {
  ok: true;
  action: 'remember';
  scope: MemoryScope;
  entry: WorldEntryRecord;
}

export interface RecallOptions {
  scope?: Partial<MemoryScope> | null;
  key?: unknown;
  category?: unknown;
  query?: unknown;
  limit?: unknown;
  family?: boolean;
}

export interface RecallResult extends JsonRecord {
  ok: true;
  action: 'recall';
  scope: MemoryScope;
  count: number;
  entries: WorldEntryRecord[];
}

export interface ForgetOptions {
  scope?: Partial<MemoryScope> | null;
  key?: unknown;
  category?: unknown;
}

export interface RemoveResult extends JsonRecord {
  ok: boolean;
  action: string;
  removed: number;
}

export interface ForgetPlacementOptions {
  scope?: Partial<MemoryScope> | null;
  pos?: unknown;
  blockName?: unknown;
}

export interface ForgetPlacementResult extends JsonRecord {
  ok: boolean;
  removed: number;
}

export interface RememberPlacementOptions {
  scope?: Partial<MemoryScope> | null;
  blockName?: unknown;
  pos?: unknown;
  kind?: unknown;
  note?: unknown;
}

export interface FindPlacementsOptions {
  scope?: Partial<MemoryScope> | null;
  names?: unknown;
  near?: unknown;
  maxDistance?: unknown;
  category?: unknown;
  limit?: unknown;
}

export interface PlacementInfo extends JsonRecord {
  key: string;
  name: string;
  x: number;
  y: number;
  z: number;
  pos: Vec3;
  distance: number;
  note: string | null;
  updatedAt: string;
  remembered: true;
}

export interface StructureBounds {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

export interface RememberStructureOptions {
  scope?: Partial<MemoryScope> | null;
  name?: unknown;
  kind?: unknown;
  bounds?: unknown;
  margin?: unknown;
  origin?: unknown;
  stations?: unknown;
  note?: unknown;
}

export interface FindStructuresOptions {
  scope?: Partial<MemoryScope> | null;
  kind?: unknown;
  limit?: unknown;
}

export interface StructureInfo extends JsonRecord {
  key: string;
  updatedAt: string;
}

export interface RememberRouteOptions {
  scope?: Partial<MemoryScope> | null;
  route?: unknown;
}

export interface FindRoutesOptions {
  scope?: Partial<MemoryScope> | null;
  near?: unknown;
  targetLevel?: unknown;
  status?: unknown;
  limit?: unknown;
}

export interface RouteInfo extends JsonRecord {
  key: string;
  updatedAt: string;
  distance: number;
}

export interface UpdateRouteProgressOptions {
  scope?: Partial<MemoryScope> | null;
  id?: unknown;
  patch?: unknown;
}

export interface ForgetRouteOptions {
  scope?: Partial<MemoryScope> | null;
  id?: unknown;
}

export interface ForgetRouteResult {
  ok: boolean;
  removed: boolean;
  id?: unknown;
}

export interface RouteProtectionOptions {
  scope?: Partial<MemoryScope> | null;
  pos?: unknown;
  includeClearance?: unknown;
  excludeRouteId?: unknown;
}

export interface RouteProtection extends JsonRecord {
  protected: boolean;
  routeId?: string;
  reason?: string;
}

export interface MiningProtectionOptions {
  scope?: Partial<MemoryScope> | null;
  pos?: unknown;
  defaultMargin?: unknown;
  depthBelow?: unknown;
}

export interface MiningProtection extends JsonRecord {
  protected: boolean;
  zone?: StructureInfo;
}

export interface RecordSurveySectorOptions {
  scope?: Partial<MemoryScope> | null;
  pos?: unknown;
  radius?: unknown;
  sectorSize?: unknown;
  ttlMs?: unknown;
}

export interface ListSurveySectorsOptions {
  scope?: Partial<MemoryScope> | null;
  limit?: unknown;
}

export interface SurveySectorInfo extends JsonRecord {
  key: string;
  sx: number;
  sz: number;
  sectorSize: number;
  radius: number;
  updatedAt: string;
}

export interface SnapshotOptions {
  scope?: Partial<MemoryScope> | null;
  limit?: unknown;
}

export interface SnapshotResult extends JsonRecord {
  ok: true;
  version: number;
  scopes: number;
  count: number;
  entries: WorldEntryRecord[];
}

export interface WorldSummary extends JsonRecord {
  source: 'postgres';
  version: number;
  scopes: number;
  entries: number;
}

function parseBounds(value: unknown): StructureBounds | null {
  if (!isRecord(value)) return null;
  const minX = Number(value['minX']);
  const maxX = Number(value['maxX']);
  const minY = Number(value['minY']);
  const maxY = Number(value['maxY']);
  const minZ = Number(value['minZ']);
  const maxZ = Number(value['maxZ']);
  if (![minX, maxX, minY, maxY, minZ, maxZ].every((n) => Number.isFinite(n))) return null;
  return { minX, maxX, minY, maxY, minZ, maxZ };
}

export class WorldMemory {
  readonly maxEntries: number;
  private readonly repository: MemoryRepository;
  private readonly clock: ClockPort;
  private readonly ids: IdPort;
  private readonly syncRepository: KnowledgeSyncRepository | null;
  private readonly getModContext: (() => Partial<ServerModContext>) | null;

  constructor(repository: MemoryRepository, options: WorldMemoryOptions) {
    this.repository = repository;
    this.clock = options.clock;
    this.ids = options.ids;
    this.syncRepository = options.syncRepository ?? null;
    this.getModContext = options.getModContext ?? null;
    this.maxEntries = Math.max(32, Number(options.maxEntries) || 500);
  }

  scopeKey(scope: Partial<MemoryScope> | null | undefined): string {
    return scopeKey(scope);
  }

  async remember(options: RememberOptions = {}): Promise<RememberResult> {
    if (typeof options.key !== 'string' || !options.key) throw new Error('memory key is required');
    const key = options.key;
    const scope = normalizeScope(options.scope);
    const sk = scopeKey(scope);
    const at = this.clock.nowIso();
    await this.repository.deleteExpiredWorldEntries(at);
    const existing = await this.repository.listWorldEntries(sk);
    const old = existing.find((entry) => entry.key === key);
    const pos = toVec3(options.pos);
    const ttlMs = Number(options.ttlMs);
    const category = truthyText(options.category, 'general');
    const note = truthyText(options.note);
    const value = cloneValue(options.value === undefined ? null : options.value);
    const modCtx = this.getModContext?.() ?? {};
    const syncKey = worldLocalSyncKey(scope.dimension, key);
    const existingTomb = this.syncRepository
      ? await this.syncRepository.getTombstone('world_entries', syncKey)
      : null;
    const relatedMods = extractRelatedModsFromValues([key, note, value], undefined, modCtx.loadedMods);
    const revision = nextRevision(old?.revision, existingTomb?.revision);
    const updatedAt = nextTimestampIso(this.clock.nowMs(), old?.updatedAt, existingTomb?.deletedAt);
    const sourceServer = modCtx.serverId ?? (scope.serverKey !== 'global' ? scope.serverKey : undefined);
    const sourceWorldId = modCtx.worldId ?? scope.worldId;
    const entry: WorldEntryRecord = {
      id: old?.id ?? `mem-${this.ids.uuid().slice(0, 10)}`,
      key,
      scope,
      category,
      value,
      ...(note ? { note } : {}),
      ...(pos ? { pos } : {}),
      portability: 'world',
      relatedMods,
      ...(sourceServer ? { sourceServer } : {}),
      ...(sourceWorldId ? { sourceWorldId } : {}),
      ...(modCtx.mcVersion ? { mcVersion: modCtx.mcVersion } : {}),
      ...(modCtx.modpackFingerprint ? { modpackFingerprint: modCtx.modpackFingerprint } : {}),
      revision,
      ...(existingTomb ? { recreatedAfter: existingTomb.deletedAt } : {}),
      createdAt: old?.createdAt ?? updatedAt,
      updatedAt,
      ...(Number.isFinite(ttlMs) && ttlMs > 0
        ? { expiresAt: new Date(this.clock.nowMs() + ttlMs).toISOString() }
        : old?.expiresAt ? { expiresAt: old.expiresAt } : {}),
    };
    if (this.syncRepository && existingTomb) {
      await this.syncRepository.deleteTombstone('world_entries', syncKey);
    }
    await this.repository.upsertWorldEntry(entry);
    await this.repository.trimWorldEntries(this.maxEntries);
    return { ok: true, action: 'remember', scope, entry: cloneValue(entry) };
  }

  async recall(options: RecallOptions = {}): Promise<RecallResult> {
    const scope = normalizeScope(options.scope);
    await this.repository.deleteExpiredWorldEntries(this.clock.nowIso());
    const family = options.family === true;
    const rows = family
      ? await this.repository.listWorldEntries(null)
      : await this.repository.listWorldEntries(scopeKey(scope));
    const entries = family
      ? rows.filter((entry) => matchesScopeFamily(entry.scope, scope, 'server'))
      : rows;
    const key = typeof options.key === 'string' ? options.key : '';
    const category = typeof options.category === 'string' ? options.category : '';
    const q = truthyText(options.query).toLowerCase() || null;
    const limit = Math.max(1, Math.min(200, Number(options.limit) || 50));
    const matched = entries
      .filter((entry) => !key || entry.key === key)
      .filter((entry) => !category || entry.category === category)
      .filter((entry) => !q || JSON.stringify(entry).toLowerCase().includes(q))
      .sort((a, b) => {
        if (family) {
          const exactA = sameScope(a.scope, scope) ? 1 : 0;
          const exactB = sameScope(b.scope, scope) ? 1 : 0;
          if (exactA !== exactB) return exactB - exactA;
        }
        return b.updatedAt.localeCompare(a.updatedAt);
      });
    const list = family
      ? matched.filter((entry, index) => matched.findIndex((other) => other.key === entry.key) === index).slice(0, limit)
      : matched.slice(0, limit);
    return { ok: true, action: 'recall', scope, count: list.length, entries: cloneValue(list) };
  }

  async forget(options: ForgetOptions = {}): Promise<RemoveResult> {
    const key = options.key;
    if (typeof key !== 'string' || !key.trim()) {
      throw new AgentError(CODES.INVALID_ARGS, 'forget requires a non-empty key');
    }
    const category = typeof options.category === 'string' && options.category ? options.category : null;
    return this.removeMatching(options.scope, 'forget', (entry) => (
      entry.key === key && (!category || entry.category === category)
    ));
  }

  private async removeMatching(
    scope: Partial<MemoryScope> | null | undefined,
    action: string,
    matches: (entry: WorldEntryRecord) => boolean,
  ): Promise<RemoveResult> {
    const sk = scopeKey(scope);
    const entries = await this.repository.listWorldEntries(sk);
    const matched = entries.filter(matches);
    const keys = matched.map((entry) => entry.key);
    if (this.syncRepository && matched.length > 0) {
      const modCtx = this.getModContext?.() ?? {};
      for (const entry of matched) {
        const syncKey = worldLocalSyncKey(entry.scope.dimension, entry.key);
        const existingTomb = await this.syncRepository.getTombstone('world_entries', syncKey);
        const sourceServer = entry.sourceServer ?? modCtx.serverId ?? entry.scope.serverKey;
        const sourceWorldId = entry.sourceWorldId ?? modCtx.worldId ?? entry.scope.worldId;
        await this.syncRepository.upsertTombstone({
          collection: 'world_entries',
          key: syncKey,
          scopeKey: sk,
          ...(sourceServer ? { sourceServer } : {}),
          ...(sourceWorldId ? { sourceWorldId } : {}),
          portability: 'world',
          revision: nextRevision(entry.revision, existingTomb?.revision),
          deletedAt: nextTimestampIso(this.clock.nowMs(), entry.updatedAt, existingTomb?.deletedAt),
          reason: action,
        });
      }
    }
    const removed = keys.length ? await this.repository.deleteWorldEntries(sk, keys) : 0;
    return { ok: removed > 0, action, removed };
  }

  async snapshot(options: SnapshotOptions = {}): Promise<SnapshotResult> {
    await this.repository.deleteExpiredWorldEntries(this.clock.nowIso());
    const scope = options.scope ? normalizeScope(options.scope) : null;
    const raw = scope
      ? await this.repository.listWorldEntries(scopeKey(scope))
      : await this.repository.listWorldEntries(null);
    const scopeCount = new Set(raw.map((entry) => scopeKey(entry.scope))).size;
    const entries = raw.map((entry) => ({ ...entry, scope: normalizeScope(entry.scope) }));
    entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const limit = Math.max(1, Math.min(500, Number(options.limit) || 200));
    return {
      ok: true,
      version: 1,
      scopes: scopeCount,
      count: entries.length,
      entries: cloneValue(entries.slice(0, limit)),
    };
  }

  async pruneExpired(): Promise<boolean> {
    const removed = await this.repository.deleteExpiredWorldEntries(this.clock.nowIso());
    return removed > 0;
  }

  async summary(filter: Partial<MemoryScope> | null = null): Promise<WorldSummary> {
    await this.repository.deleteExpiredWorldEntries(this.clock.nowIso());
    const rows = await this.repository.listWorldEntries(filter ? scopeKey(filter) : null);
    const scopes = new Set(rows.map((entry) => scopeKey(entry.scope))).size;
    return { source: 'postgres', version: 1, scopes, entries: rows.length };
  }

  async rememberPlacement(options: RememberPlacementOptions = {}): Promise<RememberResult | null> {
    const name = stripMinecraftNamespace(options.blockName);
    const p = toVec3(options.pos);
    if (!name || !p) return null;
    const floor = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
    const kind = options.kind === undefined || options.kind === null || options.kind === ''
      ? 'station' : toText(options.kind);
    const note = truthyText(options.note);
    const key = `${kind}:${name}@${floor.x},${floor.y},${floor.z}`;
    return this.remember({
      scope: options.scope ?? null,
      key,
      category: kind,
      pos: floor,
      value: { name, pos: floor, kind },
      note: note || `Placed ${name} at (${floor.x},${floor.y},${floor.z})`,
    });
  }

  async forgetPlacementAt(options: ForgetPlacementOptions = {}): Promise<ForgetPlacementResult> {
    const p = toVec3(options.pos);
    if (!p) return { ok: false, removed: 0 };
    const floor = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
    const targetName = options.blockName ? stripMinecraftNamespace(options.blockName) : null;
    const res = await this.removeMatching(options.scope, 'forget', (entry) => {
      if (entry.category !== 'station' && entry.category !== 'placed') return false;
      if (!entry.pos) return false;
      if (Math.floor(entry.pos.x) !== floor.x
        || Math.floor(entry.pos.y) !== floor.y
        || Math.floor(entry.pos.z) !== floor.z) return false;
      if (!targetName) return true;
      const value = isRecord(entry.value) ? entry.value : null;
      return stripMinecraftNamespace(value?.['name']) === targetName;
    });
    return { ok: res.removed > 0, removed: res.removed };
  }

  async findPlacements(options: FindPlacementsOptions = {}): Promise<PlacementInfo[]> {
    await this.repository.deleteExpiredWorldEntries(this.clock.nowIso());
    const entries = await this.repository.listWorldEntries(scopeKey(options.scope));
    const namesRaw = options.names;
    const rawList = Array.isArray(namesRaw) ? asArray(namesRaw) : namesRaw ? [namesRaw] : [];
    const wanted = namesRaw ? new Set(rawList.map(stripMinecraftNamespace).filter(Boolean)) : null;
    const origin = toVec3(options.near);
    const maxDistanceRaw = options.maxDistance === undefined ? 64 : Number(options.maxDistance);
    const category = options.category === undefined ? 'station' : options.category;
    const wantedCategory = typeof category === 'string' ? category : '';
    const limit = Math.max(1, Number(options.limit) || 32);
    const out: PlacementInfo[] = [];
    for (const entry of entries) {
      if (wantedCategory && entry.category !== wantedCategory) continue;
      const value = isRecord(entry.value) ? entry.value : null;
      const name = stripMinecraftNamespace(value?.['name']);
      if (wanted && wanted.size > 0 && !wanted.has(name)) continue;
      const pos = entry.pos ?? toVec3(value?.['pos']);
      if (!pos) continue;
      const dist = origin ? Math.hypot(pos.x - origin.x, pos.y - origin.y, pos.z - origin.z) : 0;
      if (origin && Number.isFinite(maxDistanceRaw) && dist > maxDistanceRaw) continue;
      const x = Math.floor(pos.x);
      const y = Math.floor(pos.y);
      const z = Math.floor(pos.z);
      out.push({
        key: entry.key,
        name,
        x,
        y,
        z,
        pos: { x, y, z },
        distance: Math.round(dist * 100) / 100,
        note: entry.note ?? null,
        updatedAt: entry.updatedAt,
        remembered: true,
      });
    }
    out.sort((a, b) => a.distance - b.distance || b.updatedAt.localeCompare(a.updatedAt));
    return out.slice(0, limit);
  }

  async rememberStructure(options: RememberStructureOptions = {}): Promise<RememberResult | null> {
    const bounds = isRecord(options.bounds) ? options.bounds : null;
    if (!bounds) return null;
    const rawMinX = Number(bounds['minX']);
    const rawMaxX = Number(bounds['maxX']);
    const rawMinY = Number(bounds['minY']);
    const rawMaxY = Number(bounds['maxY']);
    const rawMinZ = Number(bounds['minZ']);
    const rawMaxZ = Number(bounds['maxZ']);
    if (![rawMinX, rawMaxX, rawMinY, rawMaxY, rawMinZ, rawMaxZ].every((n) => Number.isFinite(n))) {
      return null;
    }
    const b: StructureBounds = {
      minX: Math.floor(Math.min(rawMinX, rawMaxX)),
      maxX: Math.floor(Math.max(rawMinX, rawMaxX)),
      minY: Math.floor(Math.min(rawMinY, rawMaxY)),
      maxY: Math.floor(Math.max(rawMinY, rawMaxY)),
      minZ: Math.floor(Math.min(rawMinZ, rawMaxZ)),
      maxZ: Math.floor(Math.max(rawMinZ, rawMaxZ)),
    };
    const origin = toVec3(options.origin);
    const center = origin
      ? { x: Math.floor(origin.x), y: Math.floor(origin.y), z: Math.floor(origin.z) }
      : { x: Math.floor((b.minX + b.maxX) / 2), y: b.minY, z: Math.floor((b.minZ + b.maxZ) / 2) };
    const kind = truthyText(options.kind, 'structure');
    const safeMargin = Math.max(0, Math.min(32, Math.floor(Number(options.margin) || 6)));
    const label = (truthyText(options.name) || `${kind}@${center.x},${center.y},${center.z}`).trim();
    const key = `structure:${label.toLowerCase().replace(/[^a-z0-9:_-]+/g, '_')}`;
    const stations = [...asArray(options.stations)];
    for (const rawStation of stations) {
      if (!isRecord(rawStation)) continue;
      const stationName = rawStation['name'];
      const stationPos = rawStation['pos'];
      if (stationName && stationPos) {
        await this.rememberPlacement({
          scope: options.scope ?? null,
          blockName: stationName,
          pos: stationPos,
          kind: 'station',
          note: `Inside ${label}`,
        });
      }
    }
    const note = truthyText(options.note)
      || `Protected ${kind} "${label}" (${b.minX}..${b.maxX}, ${b.minY}..${b.maxY}, ${b.minZ}..${b.maxZ}, margin=${safeMargin})`;
    return this.remember({
      scope: options.scope ?? null,
      key,
      category: 'structure',
      pos: center,
      value: { name: label, kind, bounds: b, margin: safeMargin, origin: center, stations: cloneValue(stations) },
      note,
    });
  }

  async findStructures(options: FindStructuresOptions = {}): Promise<StructureInfo[]> {
    await this.repository.deleteExpiredWorldEntries(this.clock.nowIso());
    const entries = await this.repository.listWorldEntries(scopeKey(options.scope));
    const kind = typeof options.kind === 'string' && options.kind ? options.kind : null;
    const list = entries
      .filter((entry) => entry.category === 'structure' && isRecord(entry.value) && isRecord(entry.value['bounds']))
      .filter((entry) => {
        if (!kind) return true;
        const value = isRecord(entry.value) ? entry.value : null;
        return value?.['kind'] === kind;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, Math.max(1, Number(options.limit) || 64));
    return cloneValue(list.map((entry) => ({
      ...(isRecord(entry.value) ? entry.value : {}),
      key: entry.key,
      updatedAt: entry.updatedAt,
    })));
  }

  /* ------------------------------- routes ------------------------------- */

  async rememberRoute(options: RememberRouteOptions = {}): Promise<RememberResult | null> {
    const route = isRecord(options.route) ? options.route : null;
    if (!route) return null;
    const id = route['id'];
    const entrance = route['entrance'];
    if (!id || !entrance) return null;
    const en = isRecord(entrance) ? entrance : null;
    const key = `route:${toText(id)}`;
    const shape = truthyText(route['shape'], 'route');
    const status = truthyText(route['status'], 'planned');
    const note = `${shape} ${status} @ ${toText(en?.['x'])},${toText(en?.['y'])},${toText(en?.['z'])}`;
    return this.remember({
      scope: options.scope ?? null,
      key,
      category: 'route',
      pos: entrance,
      value: cloneValue(route),
      note,
    });
  }

  async findRoutes(options: FindRoutesOptions = {}): Promise<RouteInfo[]> {
    await this.repository.deleteExpiredWorldEntries(this.clock.nowIso());
    const entries = await this.repository.listWorldEntries(scopeKey(options.scope));
    const origin = toVec3(options.near);
    const rawTarget = options.targetLevel;
    const hasTargetLevel = rawTarget !== null && rawTarget !== undefined
      && Number.isFinite(Number(rawTarget));
    const status = typeof options.status === 'string' && options.status ? options.status : null;
    const list: RouteInfo[] = [];
    for (const entry of entries) {
      if (entry.category !== 'route' || !isRecord(entry.value)) continue;
      const route = entry.value;
      if (status && route['status'] !== status) continue;
      if (hasTargetLevel && Math.abs(Number(route['targetLevel']) - Number(rawTarget)) > 1) continue;
      const entrance = toVec3(route['entrance']);
      const dist = origin && entrance
        ? Math.hypot(entrance.x - origin.x, entrance.y - origin.y, entrance.z - origin.z)
        : 0;
      list.push({
        ...cloneValue(route),
        key: entry.key,
        updatedAt: entry.updatedAt,
        distance: Math.round(dist * 100) / 100,
      });
    }
    list.sort((a, b) => a.distance - b.distance
      || b.updatedAt.localeCompare(a.updatedAt));
    return list.slice(0, Math.max(1, Math.min(256, Number(options.limit) || 64)));
  }

  async updateRouteProgress(options: UpdateRouteProgressOptions = {}): Promise<JsonRecord | null> {
    const id = options.id;
    if (!id) return null;
    const entries = await this.repository.listWorldEntries(scopeKey(options.scope));
    const key = `route:${toText(id)}`;
    const entry = entries.find((item) => item.key === key);
    if (entry?.category !== 'route') return null;
    if (!isRecord(entry.value)) return null;
    const patch = isRecord(options.patch) ? options.patch : {};
    const next: JsonRecord = { ...entry.value, ...cloneValue(patch), id };
    await this.rememberRoute({ scope: options.scope ?? null, route: next });
    return cloneValue(next);
  }

  async forgetRoute(options: ForgetRouteOptions = {}): Promise<ForgetRouteResult> {
    const id = options.id;
    if (!id) return { ok: false, removed: false };
    const sk = scopeKey(options.scope);
    const key = `route:${toText(id)}`;
    if (this.syncRepository) {
      const entries = await this.repository.listWorldEntries(sk);
      const existing = entries.find((e) => e.key === key);
      if (existing) {
        const modCtx = this.getModContext?.() ?? {};
        const syncKey = worldLocalSyncKey(existing.scope.dimension, key);
        const existingTomb = await this.syncRepository.getTombstone('world_entries', syncKey);
        const sourceServer = existing.sourceServer ?? modCtx.serverId ?? existing.scope.serverKey;
        const sourceWorldId = existing.sourceWorldId ?? modCtx.worldId ?? existing.scope.worldId;
        await this.syncRepository.upsertTombstone({
          collection: 'world_entries',
          key: syncKey,
          scopeKey: sk,
          ...(sourceServer ? { sourceServer } : {}),
          ...(sourceWorldId ? { sourceWorldId } : {}),
          portability: 'world',
          revision: nextRevision(existing.revision, existingTomb?.revision),
          deletedAt: nextTimestampIso(this.clock.nowMs(), existing.updatedAt, existingTomb?.deletedAt),
          reason: 'forget_route',
        });
      }
    }
    const removed = await this.repository.deleteWorldEntries(sk, [key]);
    const existed = removed > 0;
    return { ok: existed, removed: existed, id };
  }

  async isProtectedByRoute(options: RouteProtectionOptions = {}): Promise<RouteProtection> {
    const p = toVec3(options.pos);
    if (!p) return { protected: false };
    const floor = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
    const includeClearance = options.includeClearance !== false;
    const excludeRouteId = options.excludeRouteId;
    const entries = await this.repository.listWorldEntries(scopeKey(options.scope));
    for (const entry of entries) {
      if (entry.category !== 'route' || !isRecord(entry.value)) continue;
      const route = entry.value;
      if (excludeRouteId && route['id'] === excludeRouteId) continue;
      const steps = asArray(route['steps']);
      const completedSteps = route['status'] === 'complete'
        ? steps.length
        : Math.max(0, Math.min(steps.length, Number(route['completedSteps']) || 0));
      if (completedSteps <= 0) continue;
      const headroom = Number(pickValue(route['headroom'], 3));
      const routeId = toText(route['id']);
      for (let i = 0; i < completedSteps; i++) {
        const step = steps[i];
        if (!isRecord(step)) continue;
        for (const preserve of asArray(step['preserve'])) {
          const cp = toVec3(preserve);
          if (cp && Math.floor(cp.x) === floor.x && Math.floor(cp.y) === floor.y
            && Math.floor(cp.z) === floor.z) {
            return { protected: true, routeId, reason: 'route-floor-or-pillar' };
          }
        }
        if (includeClearance) {
          const stand = toVec3(step['stand']);
          if (stand && floor.x === Math.floor(stand.x) && floor.z === Math.floor(stand.z)
            && floor.y >= Math.floor(stand.y) && floor.y < Math.floor(stand.y) + headroom) {
            return { protected: true, routeId, reason: 'route-corridor' };
          }
        }
      }
    }
    return { protected: false };
  }

  /**
   * Check whether a coordinate falls inside any remembered structure's
   * protection envelope (horizontal bounding box expanded by `margin`, and
   * extending downward beneath the floor so mining never digs shafts under a
   * house).
   */
  async isProtectedFromMining(options: MiningProtectionOptions = {}): Promise<MiningProtection> {
    const p = toVec3(options.pos);
    if (!p) return { protected: false };
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    const z = Math.floor(p.z);
    const defaultMargin = options.defaultMargin === undefined ? 6 : Number(options.defaultMargin);
    const rawDepth = options.depthBelow === undefined ? 24 : Number(options.depthBelow);
    const depthBelow = Number.isFinite(rawDepth) ? rawDepth : 24;
    const structures = await this.findStructures({ scope: options.scope ?? null, limit: 128 });
    for (const structure of structures) {
      const b = parseBounds(structure['bounds']);
      if (!b) continue;
      const marginRaw = structure['margin'];
      const m = Number.isFinite(Number(marginRaw)) ? Number(marginRaw) : defaultMargin;
      if (x >= b.minX - m && x <= b.maxX + m
        && z >= b.minZ - m && z <= b.maxZ + m
        && y >= b.minY - depthBelow && y <= b.maxY + Math.max(4, Math.ceil(m / 2))) {
        return { protected: true, zone: structure };
      }
    }
    return { protected: false };
  }

  async recordSurveySector(options: RecordSurveySectorOptions = {}): Promise<RememberResult | null> {
    const raw = isRecord(options.pos) ? options.pos : null;
    if (!raw) return null;
    const x = Number(raw['x']);
    const z = Number(raw['z']);
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    const yRaw = Number(raw['y']);
    const y = Number.isFinite(yRaw) ? yRaw : 64;
    const size = Math.max(16, Math.floor(Number(options.sectorSize) || 32));
    const sx = Math.floor(x / size);
    const sz = Math.floor(z / size);
    const key = `survey:${String(size)}:${String(sx)},${String(sz)}`;
    const ttlMs = options.ttlMs === undefined ? 7 * 24 * 3600 * 1000 : options.ttlMs;
    return this.remember({
      scope: options.scope ?? null,
      key,
      category: 'survey_sector',
      value: { sx, sz, sectorSize: size, radius: Number(options.radius) || 64 },
      pos: { x: sx * size + size / 2, y, z: sz * size + size / 2 },
      ttlMs,
    });
  }

  async listSurveySectors(options: ListSurveySectorsOptions = {}): Promise<SurveySectorInfo[]> {
    const res = await this.recall({
      scope: options.scope ?? null,
      category: 'survey_sector',
      limit: options.limit,
    });
    const out: SurveySectorInfo[] = [];
    for (const entry of res.entries) {
      const value = isRecord(entry.value) ? entry.value : null;
      if (!value) continue;
      const sx = toFiniteNumber(value['sx']);
      const sz = toFiniteNumber(value['sz']);
      if (sx === null || sz === null || !Number.isInteger(sx) || !Number.isInteger(sz)) continue;
      out.push({
        key: entry.key,
        sx,
        sz,
        sectorSize: Number(value['sectorSize']) || 32,
        radius: Number(value['radius']) || 64,
        updatedAt: entry.updatedAt,
      });
    }
    return out;
  }

  async handle(args: JsonRecord = {}, scope: Partial<MemoryScope> = {}): Promise<JsonRecord> {
    const action = truthyText(args['action'], 'recall').toLowerCase();
    if (action === 'remember' || action === 'save') {
      return this.remember({
        scope,
        key: args['key'],
        category: args['category'],
        value: args['value'],
        note: args['note'],
        pos: args['pos'],
        ttlMs: args['ttlMs'],
      });
    }
    if (action === 'recall' || action === 'get' || action === 'list') {
      return this.recall({
        scope,
        key: args['key'],
        category: args['category'],
        query: args['query'],
        limit: args['limit'],
        family: args['family'] !== false,
      });
    }
    if (action === 'forget' || action === 'delete') {
      return this.forget({ scope, key: args['key'], category: args['category'] });
    }
    if (action === 'clear_world') {
      if (!scope.serverKey || !scope.dimension || args['confirm'] !== true || args['allScopes']) {
        throw new AgentError(CODES.INVALID_ARGS, 'clear_world requires confirm=true and a single current scope');
      }
      const rawCategory = args['category'];
      if (rawCategory !== undefined && (typeof rawCategory !== 'string' || !rawCategory.trim())) {
        throw new AgentError(CODES.INVALID_ARGS, 'Expected a non-empty category');
      }
      const category = typeof rawCategory === 'string' ? rawCategory : null;
      const res = await this.removeMatching(scope, action, (entry) => (
        !category || entry.category === category
      ));
      return { ...res, action, scope };
    }
    if (action === 'snapshot') {
      return this.snapshot({
        scope: args['allScopes'] === true ? null : scope,
        limit: args['limit'],
      });
    }
    if (action === 'stations' || action === 'placements') {
      const items = await this.findPlacements({
        scope,
        names: pickValue(args['names'], args['name'], args['query']),
        near: pickValue(args['position'], args['pos']),
        maxDistance: args['radius'] ?? 128,
        limit: args['limit'] ?? 50,
      });
      return { ok: true, action: 'stations', scope: normalizeScope(scope), count: items.length, stations: items };
    }
    if (action === 'structures' || action === 'zones') {
      const structures = await this.findStructures({
        scope,
        kind: pickValue(args['kind']),
        limit: args['limit'] ?? 50,
      });
      return { ok: true, action: 'structures', scope: normalizeScope(scope), count: structures.length, structures };
    }
    if (action === 'is_protected') {
      const res = await this.isProtectedFromMining({
        scope,
        pos: pickValue(args['position'], args['pos']),
        defaultMargin: args['margin'] ?? 6,
      });
      return { ok: true, action: 'is_protected', scope: normalizeScope(scope), ...res };
    }
    throw new Error(`Unknown memory action "${String(args['action'])}". Supported: remember, recall, forget, snapshot, stations, structures, is_protected`);
  }
}
