/**
 * In-memory implementations of the storage repository ports (`MemoryRepository`,
 * `AtlasRepository`, `PresetRepository`).
 *
 * Used automatically when no PostgreSQL instance is reachable so the entire
 * runtime (2D atlas, hotspots, memory, chests, episodes, experiences, custom
 * presets) works normally during a process lifetime without persisting across
 * restarts.
 */
import type { PresetManifest, PresetRepository } from '../../modules/automation/index.ts';
import {
  scopeKey as toScopeKey,
  type CandidateRecord,
  type ChestRecord,
  type EpisodeQuery,
  type EpisodeRecord,
  type ExperienceRecord,
  type HazardRecord,
  type IncidentRecord,
  type MemoryRepository,
  type RagVectorRecord,
  type WorldEntryRecord,
} from '../../modules/memory/index.ts';
import type {
  AtlasCellFilter,
  AtlasCellRecord,
  AtlasCoverageFilter,
  AtlasCoverageRecord,
  AtlasHotspotFilter,
  AtlasHotspotRecord,
  AtlasRepository,
  Bounds3D,
  ContainerItemIndexRecord,
  ContainerItemSearchQuery,
} from '../../modules/perception/index.ts';

function cloneRecord<T>(value: T): T {
  return structuredClone(value);
}

function compareIsoDesc(a: string | undefined, b: string | undefined): number {
  const ta = a === undefined || a === '' ? Number.NEGATIVE_INFINITY : Date.parse(a);
  const tb = b === undefined || b === '' ? Number.NEGATIVE_INFINITY : Date.parse(b);
  const na = Number.isNaN(ta) ? Number.NEGATIVE_INFINITY : ta;
  const nb = Number.isNaN(tb) ? Number.NEGATIVE_INFINITY : tb;
  if (na === nb) return 0;
  return nb > na ? 1 : -1;
}

function compareIsoAsc(a: string | undefined, b: string | undefined): number {
  return compareIsoDesc(b, a);
}

function keepLimit(limit: number | undefined): number | null {
  if (limit === undefined || !Number.isFinite(limit)) return null;
  return Math.max(0, Math.trunc(limit));
}

function chestPosKey(x: number, y: number, z: number): string {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
}

function bboxRange(bbox: Bounds3D): {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
} | null {
  const { min, max } = bbox;
  if (![min.x, max.x, min.z, max.z].every((value) => Number.isFinite(value))) return null;
  return {
    minX: Math.min(min.x, max.x),
    maxX: Math.max(min.x, max.x),
    minZ: Math.min(min.z, max.z),
    maxZ: Math.max(min.z, max.z),
  };
}

function trimMap<V>(
  map: Map<string, V>,
  maxEntries: number,
  compareKeepFirst: (a: V, b: V) => number,
): void {
  const keep = keepLimit(maxEntries);
  if (keep === null || map.size <= keep) return;
  const sorted = [...map.entries()].sort(([, a], [, b]) => compareKeepFirst(a, b));
  for (let i = keep; i < sorted.length; i += 1) {
    const entry = sorted[i];
    if (entry !== undefined) map.delete(entry[0]);
  }
}

/* -------------------------------------------------------------------------- */
/* MemoryRepository                                                           */
/* -------------------------------------------------------------------------- */

export function createInMemoryMemoryRepository(): MemoryRepository {
  const worldEntries = new Map<string, WorldEntryRecord>();
  const episodes = new Map<string, EpisodeRecord>();
  const experiences = new Map<string, ExperienceRecord>();
  const incidents = new Map<string, IncidentRecord>();
  const hazards = new Map<string, HazardRecord>();
  const candidates = new Map<string, CandidateRecord>();
  const chests = new Map<string, ChestRecord>();
  const vectors = new Map<string, RagVectorRecord>();

  const worldKey = (scopeKey: string, entryKey: string): string => `${scopeKey}\0${entryKey}`;
  const chestKey = (scopeKey: string, posKey: string): string => `${scopeKey}\0${posKey}`;

  return {
    listWorldEntries(scopeKey: string | null): Promise<WorldEntryRecord[]> {
      const items: WorldEntryRecord[] = [];
      for (const entry of worldEntries.values()) {
        if (scopeKey === null || toScopeKey(entry.scope) === scopeKey) {
          items.push(cloneRecord(entry));
        }
      }
      items.sort((a, b) => compareIsoDesc(a.updatedAt, b.updatedAt) || b.id.localeCompare(a.id));
      return Promise.resolve(items);
    },

    upsertWorldEntry(entry: WorldEntryRecord): Promise<void> {
      worldEntries.set(worldKey(toScopeKey(entry.scope), entry.key), cloneRecord(entry));
      return Promise.resolve();
    },

    upsertWorldEntries(entries: readonly WorldEntryRecord[]): Promise<void> {
      for (const entry of entries) {
        worldEntries.set(worldKey(toScopeKey(entry.scope), entry.key), cloneRecord(entry));
      }
      return Promise.resolve();
    },

    deleteWorldEntries(scopeKey: string, keys: readonly string[]): Promise<number> {
      let deleted = 0;
      for (const key of keys) {
        if (worldEntries.delete(worldKey(scopeKey, key))) deleted += 1;
      }
      return Promise.resolve(deleted);
    },

    deleteExpiredWorldEntries(nowIso: string): Promise<number> {
      const now = Date.parse(nowIso);
      if (Number.isNaN(now)) return Promise.resolve(0);
      let deleted = 0;
      for (const [key, entry] of worldEntries.entries()) {
        if (entry.expiresAt === undefined || entry.expiresAt === '') continue;
        const expires = Date.parse(entry.expiresAt);
        if (!Number.isNaN(expires) && expires <= now) {
          worldEntries.delete(key);
          deleted += 1;
        }
      }
      return Promise.resolve(deleted);
    },

    trimWorldEntries(maxEntries: number): Promise<void> {
      trimMap(worldEntries, maxEntries, (a, b) => compareIsoDesc(a.updatedAt, b.updatedAt) || b.id.localeCompare(a.id));
      return Promise.resolve();
    },

    hasEpisode(id: string): Promise<boolean> {
      return Promise.resolve(episodes.has(id));
    },

    insertEpisodes(entries: readonly EpisodeRecord[]): Promise<void> {
      for (const entry of entries) {
        if (!episodes.has(entry.id)) episodes.set(entry.id, cloneRecord(entry));
      }
      return Promise.resolve();
    },

    listEpisodes(query: EpisodeQuery): Promise<EpisodeRecord[]> {
      const items: EpisodeRecord[] = [];
      for (const entry of episodes.values()) {
        if (query.scopeKey !== undefined && query.scopeKey !== '' && toScopeKey(entry.scope) !== query.scopeKey) {
          continue;
        }
        if (query.experienceId !== undefined && query.experienceId !== '' && entry.experienceId !== query.experienceId) {
          continue;
        }
        if (query.tool !== undefined && query.tool !== '' && entry.tool !== query.tool) continue;
        if (query.target !== undefined && query.target !== '' && entry.target !== query.target) continue;
        if (query.outcome !== undefined && query.outcome !== '' && entry.outcome !== query.outcome) continue;
        if (query.strategy !== undefined && query.strategy !== '' && entry.strategy !== query.strategy) continue;
        if (query.taskId !== undefined && query.taskId !== '') {
          const matchesTask = entry.taskId === query.taskId
            || entry.jobId === query.taskId
            || entry.goalId === query.taskId
            || entry.parentTaskId === query.taskId
            || entry.stepId === query.taskId
            || entry.attemptId === query.taskId;
          if (!matchesTask) continue;
        }
        items.push(cloneRecord(entry));
      }
      items.sort((a, b) => compareIsoAsc(a.at, b.at) || a.id.localeCompare(b.id));
      return Promise.resolve(items);
    },

    clearEpisodes(scopeKey: string): Promise<number> {
      let deleted = 0;
      for (const [id, entry] of episodes.entries()) {
        if (toScopeKey(entry.scope) === scopeKey) {
          episodes.delete(id);
          deleted += 1;
        }
      }
      return Promise.resolve(deleted);
    },

    trimEpisodes(limit: number): Promise<void> {
      trimMap(episodes, limit, (a, b) => compareIsoDesc(a.at, b.at) || b.id.localeCompare(a.id));
      return Promise.resolve();
    },

    listExperiences(scopeKey: string | null): Promise<ExperienceRecord[]> {
      const items: ExperienceRecord[] = [];
      for (const entry of experiences.values()) {
        if (scopeKey === null || toScopeKey(entry.scope) === scopeKey) {
          items.push(cloneRecord(entry));
        }
      }
      items.sort((a, b) => compareIsoDesc(a.updatedAt, b.updatedAt) || b.id.localeCompare(a.id));
      return Promise.resolve(items);
    },

    getExperience(id: string): Promise<ExperienceRecord | null> {
      const entry = experiences.get(id);
      return Promise.resolve(entry === undefined ? null : cloneRecord(entry));
    },

    upsertExperience(entry: ExperienceRecord): Promise<void> {
      experiences.set(entry.id, cloneRecord(entry));
      return Promise.resolve();
    },

    deleteExperiences(ids: readonly string[]): Promise<number> {
      let deleted = 0;
      for (const id of ids) {
        if (experiences.delete(id)) deleted += 1;
      }
      return Promise.resolve(deleted);
    },

    trimExperiences(maxEntries: number): Promise<void> {
      trimMap(experiences, maxEntries, (a, b) => compareIsoDesc(a.updatedAt, b.updatedAt) || b.id.localeCompare(a.id));
      return Promise.resolve();
    },

    listIncidents(scopeKey: string | null): Promise<IncidentRecord[]> {
      const items: IncidentRecord[] = [];
      for (const entry of incidents.values()) {
        if (scopeKey === null || toScopeKey(entry.scope) === scopeKey) {
          items.push(cloneRecord(entry));
        }
      }
      items.sort((a, b) => compareIsoDesc(a.at, b.at) || b.id.localeCompare(a.id));
      return Promise.resolve(items);
    },

    insertIncident(record: IncidentRecord): Promise<void> {
      if (!incidents.has(record.id)) incidents.set(record.id, cloneRecord(record));
      return Promise.resolve();
    },

    trimIncidents(limit: number): Promise<void> {
      trimMap(incidents, limit, (a, b) => compareIsoDesc(a.at, b.at) || b.id.localeCompare(a.id));
      return Promise.resolve();
    },

    listHazards(scopeKey: string | null): Promise<HazardRecord[]> {
      const items: HazardRecord[] = [];
      for (const entry of hazards.values()) {
        if (scopeKey === null || toScopeKey(entry.scope) === scopeKey) {
          items.push(cloneRecord(entry));
        }
      }
      items.sort((a, b) => compareIsoDesc(a.lastAt, b.lastAt) || b.key.localeCompare(a.key));
      return Promise.resolve(items);
    },

    upsertHazard(record: HazardRecord): Promise<void> {
      hazards.set(record.key, cloneRecord(record));
      return Promise.resolve();
    },

    deleteHazards(keys: readonly string[]): Promise<number> {
      let deleted = 0;
      for (const key of keys) {
        if (hazards.delete(key)) deleted += 1;
      }
      return Promise.resolve(deleted);
    },

    trimHazards(limit: number): Promise<void> {
      trimMap(hazards, limit, (a, b) => compareIsoDesc(a.lastAt, b.lastAt) || b.key.localeCompare(a.key));
      return Promise.resolve();
    },

    listCandidates(scopeKey: string | null): Promise<CandidateRecord[]> {
      const items: CandidateRecord[] = [];
      for (const entry of candidates.values()) {
        if (scopeKey === null || toScopeKey(entry.scope) === scopeKey) {
          items.push(cloneRecord(entry));
        }
      }
      items.sort((a, b) => compareIsoDesc(a.lastAt, b.lastAt) || b.key.localeCompare(a.key));
      return Promise.resolve(items);
    },

    upsertCandidate(record: CandidateRecord): Promise<void> {
      candidates.set(record.key, cloneRecord(record));
      return Promise.resolve();
    },

    deleteCandidates(keys: readonly string[]): Promise<number> {
      let deleted = 0;
      for (const key of keys) {
        if (candidates.delete(key)) deleted += 1;
      }
      return Promise.resolve(deleted);
    },

    trimCandidates(limit: number): Promise<void> {
      trimMap(candidates, limit, (a, b) => compareIsoDesc(a.lastAt, b.lastAt) || b.key.localeCompare(a.key));
      return Promise.resolve();
    },

    listChests(scopeKey: string): Promise<ChestRecord[]> {
      const items: ChestRecord[] = [];
      const prefix = `${scopeKey}\0`;
      for (const [key, entry] of chests.entries()) {
        if (key.startsWith(prefix)) items.push(cloneRecord(entry));
      }
      items.sort(
        (a, b) =>
          compareIsoDesc(a.lastInspectedAt, b.lastInspectedAt)
          || chestPosKey(a.pos.x, a.pos.y, a.pos.z).localeCompare(chestPosKey(b.pos.x, b.pos.y, b.pos.z)),
      );
      return Promise.resolve(items);
    },

    listAllChests(): Promise<ChestRecord[]> {
      const items = [...chests.values()].map(cloneRecord);
      items.sort(
        (a, b) =>
          compareIsoDesc(a.lastInspectedAt, b.lastInspectedAt)
          || toScopeKey(a.scope).localeCompare(toScopeKey(b.scope))
          || chestPosKey(a.pos.x, a.pos.y, a.pos.z).localeCompare(chestPosKey(b.pos.x, b.pos.y, b.pos.z)),
      );
      return Promise.resolve(items);
    },

    getChest(scopeKey: string, posKey: string): Promise<ChestRecord | null> {
      const entry = chests.get(chestKey(scopeKey, posKey));
      return Promise.resolve(entry === undefined ? null : cloneRecord(entry));
    },

    upsertChest(scopeKey: string, record: ChestRecord): Promise<void> {
      chests.set(chestKey(scopeKey, chestPosKey(record.pos.x, record.pos.y, record.pos.z)), cloneRecord(record));
      return Promise.resolve();
    },

    deleteChest(scopeKey: string, posKey: string): Promise<boolean> {
      return Promise.resolve(chests.delete(chestKey(scopeKey, posKey)));
    },

    loadVectors(model: string): Promise<RagVectorRecord[]> {
      const items: RagVectorRecord[] = [];
      for (const entry of vectors.values()) {
        if (entry.model === model) items.push(cloneRecord(entry));
      }
      items.sort((a, b) => compareIsoDesc(a.updatedAt ?? undefined, b.updatedAt ?? undefined) || a.docId.localeCompare(b.docId));
      return Promise.resolve(items);
    },

    saveVectors(model: string, records: readonly RagVectorRecord[]): Promise<void> {
      const now = new Date().toISOString();
      for (const record of records) {
        vectors.set(record.docId, {
          ...cloneRecord(record),
          model,
          updatedAt: record.updatedAt ?? now,
        });
      }
      return Promise.resolve();
    },

    trimVectors(model: string, maxVectors: number): Promise<void> {
      const keep = keepLimit(maxVectors);
      if (keep === null) return Promise.resolve();
      const matching = [...vectors.entries()]
        .filter(([, entry]) => entry.model === model)
        .sort(([, a], [, b]) => compareIsoDesc(a.updatedAt ?? undefined, b.updatedAt ?? undefined) || a.docId.localeCompare(b.docId));
      for (let i = keep; i < matching.length; i += 1) {
        const entry = matching[i];
        if (entry !== undefined) vectors.delete(entry[0]);
      }
      return Promise.resolve();
    },

    ping(): Promise<void> {
      return Promise.resolve();
    },
  };
}

/* -------------------------------------------------------------------------- */
/* AtlasRepository                                                            */
/* -------------------------------------------------------------------------- */

export function createInMemoryAtlasRepository(): AtlasRepository {
  const hotspots = new Map<string, AtlasHotspotRecord>();
  const cells = new Map<string, AtlasCellRecord>();
  const coverage = new Map<string, AtlasCoverageRecord>();
  const containerItems = new Map<string, ContainerItemIndexRecord>();

  const hotspotKey = (scopeKey: string, id: string): string => `${scopeKey}\0${id}`;
  const cellKey = (record: AtlasCellRecord): string =>
    `${record.scopeKey}\0${record.layer}\0${record.zoom}\0${record.cellX}\0${record.cellY}\0${record.cellZ}`;
  const coverageKey = (scopeKey: string, regionX: number, regionZ: number): string =>
    `${scopeKey}\0${regionX}\0${regionZ}`;
  const containerKey = (scopeKey: string, itemId: string, posKey: string): string =>
    `${scopeKey}\0${itemId}\0${posKey}`;

  return {
    upsertHotspot(record: AtlasHotspotRecord): Promise<void> {
      hotspots.set(hotspotKey(record.scopeKey, record.id), cloneRecord(record));
      return Promise.resolve();
    },

    upsertHotspots(records: readonly AtlasHotspotRecord[]): Promise<void> {
      for (const record of records) {
        hotspots.set(hotspotKey(record.scopeKey, record.id), cloneRecord(record));
      }
      return Promise.resolve();
    },

    getHotspot(scopeKey: string, id: string): Promise<AtlasHotspotRecord | null> {
      const record = hotspots.get(hotspotKey(scopeKey, id));
      return Promise.resolve(record === undefined ? null : cloneRecord(record));
    },

    listHotspots(scopeKey: string, filter: AtlasHotspotFilter = {}): Promise<AtlasHotspotRecord[]> {
      const limit = keepLimit(filter.limit);
      if (limit === 0) return Promise.resolve([]);
      const range = filter.bbox !== undefined ? bboxRange(filter.bbox) : null;
      if (filter.bbox !== undefined && range === null) return Promise.resolve([]);

      const items: AtlasHotspotRecord[] = [];
      for (const record of hotspots.values()) {
        if (record.scopeKey !== scopeKey) continue;
        if (filter.type !== undefined && record.type !== filter.type) continue;
        if (filter.status !== undefined && record.status !== filter.status) continue;
        if (filter.affiliation !== undefined && record.affiliation !== filter.affiliation) continue;
        if (range !== null) {
          if (record.bounds !== undefined) {
            const overlaps = record.bounds.min.x <= range.maxX
              && record.bounds.max.x >= range.minX
              && record.bounds.min.z <= range.maxZ
              && record.bounds.max.z >= range.minZ;
            if (!overlaps) continue;
          } else if (record.centroid !== undefined) {
            const inside = record.centroid.x >= range.minX
              && record.centroid.x <= range.maxX
              && record.centroid.z >= range.minZ
              && record.centroid.z <= range.maxZ;
            if (!inside) continue;
          } else {
            continue;
          }
        }
        items.push(cloneRecord(record));
      }
      items.sort((a, b) => compareIsoDesc(a.updatedAt, b.updatedAt) || a.id.localeCompare(b.id));
      return Promise.resolve(limit === null ? items : items.slice(0, limit));
    },

    deleteHotspots(scopeKey: string, ids: readonly string[]): Promise<number> {
      let deleted = 0;
      for (const id of ids) {
        if (hotspots.delete(hotspotKey(scopeKey, id))) deleted += 1;
      }
      return Promise.resolve(deleted);
    },

    upsertCells(records: readonly AtlasCellRecord[]): Promise<void> {
      for (const record of records) {
        cells.set(cellKey(record), cloneRecord(record));
      }
      return Promise.resolve();
    },

    listCells(scopeKey: string, filter: AtlasCellFilter = {}): Promise<AtlasCellRecord[]> {
      const limit = keepLimit(filter.limit);
      if (limit === 0) return Promise.resolve([]);
      const range = filter.bbox !== undefined ? bboxRange(filter.bbox) : null;
      if (filter.bbox !== undefined && range === null) return Promise.resolve([]);

      const items: AtlasCellRecord[] = [];
      for (const record of cells.values()) {
        if (record.scopeKey !== scopeKey) continue;
        if (filter.layer !== undefined && record.layer !== filter.layer) continue;
        if (filter.zoom !== undefined && record.zoom !== filter.zoom) continue;
        if (range !== null) {
          if (
            record.cellX < range.minX
            || record.cellX > range.maxX
            || record.cellZ < range.minZ
            || record.cellZ > range.maxZ
          ) {
            continue;
          }
        }
        items.push(cloneRecord(record));
      }
      items.sort(
        (a, b) =>
          compareIsoDesc(a.updatedAt, b.updatedAt)
          || a.layer.localeCompare(b.layer)
          || a.zoom - b.zoom
          || a.cellX - b.cellX
          || a.cellY - b.cellY
          || a.cellZ - b.cellZ,
      );
      return Promise.resolve(limit === null ? items : items.slice(0, limit));
    },

    upsertCoverage(records: readonly AtlasCoverageRecord[]): Promise<void> {
      for (const record of records) {
        coverage.set(coverageKey(record.scopeKey, record.regionX, record.regionZ), cloneRecord(record));
      }
      return Promise.resolve();
    },

    getCoverage(scopeKey: string, regionX: number, regionZ: number): Promise<AtlasCoverageRecord | null> {
      const record = coverage.get(coverageKey(scopeKey, regionX, regionZ));
      return Promise.resolve(record === undefined ? null : cloneRecord(record));
    },

    listCoverage(scopeKey: string, filter: AtlasCoverageFilter = {}): Promise<AtlasCoverageRecord[]> {
      const limit = keepLimit(filter.limit);
      if (limit === 0) return Promise.resolve([]);
      const sinceMs = filter.since !== undefined ? Date.parse(filter.since) : Number.NaN;
      const bbox = filter.bbox;
      let minX = Number.NEGATIVE_INFINITY;
      let maxX = Number.POSITIVE_INFINITY;
      let minZ = Number.NEGATIVE_INFINITY;
      let maxZ = Number.POSITIVE_INFINITY;
      if (bbox !== undefined) {
        if (![bbox.minRegionX, bbox.maxRegionX, bbox.minRegionZ, bbox.maxRegionZ].every((v) => Number.isFinite(v))) {
          return Promise.resolve([]);
        }
        minX = Math.min(bbox.minRegionX, bbox.maxRegionX);
        maxX = Math.max(bbox.minRegionX, bbox.maxRegionX);
        minZ = Math.min(bbox.minRegionZ, bbox.maxRegionZ);
        maxZ = Math.max(bbox.minRegionZ, bbox.maxRegionZ);
      }

      const items: AtlasCoverageRecord[] = [];
      for (const record of coverage.values()) {
        if (record.scopeKey !== scopeKey) continue;
        if (filter.source !== undefined && record.source !== filter.source) continue;
        if (filter.since !== undefined && !Number.isNaN(sinceMs)) {
          const exploredMs = Date.parse(record.exploredAt);
          if (Number.isNaN(exploredMs) || exploredMs < sinceMs) continue;
        }
        if (record.regionX < minX || record.regionX > maxX || record.regionZ < minZ || record.regionZ > maxZ) {
          continue;
        }
        items.push(cloneRecord(record));
      }
      items.sort(
        (a, b) =>
          compareIsoDesc(a.exploredAt, b.exploredAt)
          || a.regionX - b.regionX
          || a.regionZ - b.regionZ,
      );
      return Promise.resolve(limit === null ? items : items.slice(0, limit));
    },

    upsertContainerItems(records: readonly ContainerItemIndexRecord[]): Promise<void> {
      for (const record of records) {
        containerItems.set(containerKey(record.scopeKey, record.itemId, record.containerPosKey), cloneRecord(record));
      }
      return Promise.resolve();
    },

    searchContainerItems(query: ContainerItemSearchQuery = {}): Promise<ContainerItemIndexRecord[]> {
      const limit = keepLimit(query.limit);
      if (limit === 0) return Promise.resolve([]);
      const minCount = query.minCount ?? 1;
      if (!Number.isFinite(minCount)) return Promise.resolve([]);
      const range = query.bbox !== undefined ? bboxRange(query.bbox) : null;
      if (query.bbox !== undefined && range === null) return Promise.resolve([]);

      const items: ContainerItemIndexRecord[] = [];
      for (const record of containerItems.values()) {
        if (query.scopeKey !== undefined && record.scopeKey !== query.scopeKey) continue;
        if (query.itemId !== undefined && record.itemId !== query.itemId) continue;
        if (query.containerType !== undefined && record.containerType !== query.containerType) continue;
        if (record.count < minCount) continue;
        if (range !== null) {
          if (
            record.containerPos.x < range.minX
            || record.containerPos.x > range.maxX
            || record.containerPos.z < range.minZ
            || record.containerPos.z > range.maxZ
          ) {
            continue;
          }
        }
        items.push(cloneRecord(record));
      }
      items.sort(
        (a, b) =>
          compareIsoDesc(a.lastVerifiedAt, b.lastVerifiedAt)
          || a.itemId.localeCompare(b.itemId)
          || a.scopeKey.localeCompare(b.scopeKey)
          || a.containerPosKey.localeCompare(b.containerPosKey),
      );
      return Promise.resolve(limit === null ? items : items.slice(0, limit));
    },

    deleteContainerItem(scopeKey: string, itemId: string, containerPosKey: string): Promise<boolean> {
      return Promise.resolve(containerItems.delete(containerKey(scopeKey, itemId, containerPosKey)));
    },

    deleteContainerItemsAt(scopeKey: string, containerPosKey: string): Promise<number> {
      let deleted = 0;
      for (const [key, record] of containerItems.entries()) {
        if (record.scopeKey === scopeKey && record.containerPosKey === containerPosKey) {
          containerItems.delete(key);
          deleted += 1;
        }
      }
      return Promise.resolve(deleted);
    },

    clearContainerItems(scopeKey: string): Promise<number> {
      let deleted = 0;
      for (const [key, record] of containerItems.entries()) {
        if (record.scopeKey === scopeKey) {
          containerItems.delete(key);
          deleted += 1;
        }
      }
      return Promise.resolve(deleted);
    },

    ping(): Promise<void> {
      return Promise.resolve();
    },
  };
}

/* -------------------------------------------------------------------------- */
/* PresetRepository                                                           */
/* -------------------------------------------------------------------------- */

export function createInMemoryPresetRepository(): PresetRepository {
  const current = new Map<string, PresetManifest>();
  const versions = new Map<string, PresetManifest[]>();

  const presetKey = (scopeKey: string, name: string): string => `${scopeKey}\0${name}`;

  const archive = (key: string): void => {
    const existing = current.get(key);
    if (existing === undefined) return;
    const history = versions.get(key) ?? [];
    const idx = history.findIndex((item) => item.version === existing.version);
    const snapshot = cloneRecord(existing);
    if (idx >= 0) history[idx] = snapshot;
    else history.push(snapshot);
    versions.set(key, history);
  };

  return {
    list(scopeKey: string): Promise<PresetManifest[]> {
      const prefix = `${scopeKey}\0`;
      const items: PresetManifest[] = [];
      for (const [key, manifest] of current.entries()) {
        if (key.startsWith(prefix)) items.push(cloneRecord(manifest));
      }
      items.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
      return Promise.resolve(items);
    },

    get(scopeKey: string, name: string): Promise<PresetManifest | null> {
      const manifest = current.get(presetKey(scopeKey, name));
      return Promise.resolve(manifest === undefined ? null : cloneRecord(manifest));
    },

    upsert(scopeKey: string, preset: PresetManifest): Promise<void> {
      const key = presetKey(scopeKey, preset.name);
      archive(key);
      current.set(key, cloneRecord(preset));
      return Promise.resolve();
    },

    delete(scopeKey: string, name: string): Promise<boolean> {
      const key = presetKey(scopeKey, name);
      if (!current.has(key)) return Promise.resolve(false);
      archive(key);
      return Promise.resolve(current.delete(key));
    },

    setEnabled(scopeKey: string, name: string, enabled: boolean): Promise<PresetManifest | null> {
      const key = presetKey(scopeKey, name);
      const existing = current.get(key);
      if (existing === undefined) return Promise.resolve(null);
      const updated: PresetManifest = {
        ...cloneRecord(existing),
        enabled,
        updatedAt: new Date().toISOString(),
      };
      current.set(key, updated);
      return Promise.resolve(cloneRecord(updated));
    },

    listVersions(scopeKey: string, name: string): Promise<PresetManifest[]> {
      const history = versions.get(presetKey(scopeKey, name)) ?? [];
      return Promise.resolve(
        [...history].sort((a, b) => b.version - a.version).map(cloneRecord),
      );
    },

    getVersion(scopeKey: string, name: string, version: number): Promise<PresetManifest | null> {
      const key = presetKey(scopeKey, name);
      const archived = (versions.get(key) ?? []).find((item) => item.version === version);
      if (archived !== undefined) return Promise.resolve(cloneRecord(archived));
      const active = current.get(key);
      if (active?.version === version) return Promise.resolve(cloneRecord(active));
      return Promise.resolve(null);
    },
  };
}
