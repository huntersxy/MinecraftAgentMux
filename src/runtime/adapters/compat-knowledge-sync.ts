/**
 * Cross-bot incremental knowledge sync client for the compat-mod HTTP bridge
 * (`/knowledge/v1/*`).
 *
 * Guarantees:
 *  - Graceful degradation: old compat-mod servers lacking `/knowledge/v1/capabilities`
 *    (HTTP 404/405/501/503 or unreachable) simply disable sync for the session without
 *    throwing or polluting logs.
 *  - Incremental bidirectional sync: pulls changes strictly after `lastPulledSeq`,
 *    pushes only items/tombstones whose `(revision, updatedAt)` differ from the
 *    per-(serverId, worldId, collection) acknowledged watermark map.
 *  - Strict tombstone anti-resurrection: applies server tombstones locally (recording
 *    them in `KnowledgeSyncRepository`), rejects stale remote live items defeated by
 *    local tombstones, and supports legitimate same-key rebuilds via higher revision.
 *  - Mod/server/world isolation:
 *      - `experiences` / `presets`: cross-server portable (`vanilla` always, `mod`
 *        only when all `relatedMods` are loaded on target server, `server`/`world`
 *        only when matching target server/world).
 *      - `world_entries` / `atlas_hotspots`: strictly same-server AND same-world
 *        (never cross-server or cross-world).
 *      - `atlas_cells` and raw telemetry are never synced.
 */
import type { PresetManifest, PresetRepository } from '../../modules/automation/index.ts';
import {
  PORTABLE_COLLECTIONS,
  SYNC_COLLECTIONS,
  WORLD_LOCAL_COLLECTIONS,
  compareTombstones,
  compareVersions,
  evaluateApplicability,
  extractRelatedModsFromValues,
  inferExperienceMeta,
  inferWorldEntryMeta,
  maxIso,
  mergeExperienceRecords,
  mergeWorldEntryRecords,
  minIso,
  normalizeModIdList,
  normalizePortability,
  parseIsoMs,
  parseWorldLocalSyncKey,
  tombstoneWins,
  unionStringList,
  worldLocalSyncKey,
  type ExperienceRecord,
  type JsonRecord,
  type KnowledgePortability,
  type KnowledgeSyncRepository,
  type KnowledgeSyncStateRecord,
  type MemoryRepository,
  type MemoryScope,
  type PushedItemWatermark,
  type ServerModContext,
  type SyncCollection,
  type SyncItemEnvelope,
  type TombstoneRecord,
  type WorldEntryRecord,
} from '../../modules/memory/index.ts';
import {
  type AtlasHotspotRecord,
  type AtlasRepository,
  perceptionScopeKey,
} from '../../modules/perception/index.ts';
import type { ClockPort, EnvPort, HttpClientPort, LoggerPort } from '../../ports/platform.ts';
import { normalizeCompatContextBaseUrl } from './compat-context-protocol.ts';

export const KNOWLEDGE_SYNC_CAPABILITIES_PATH = '/knowledge/v1/capabilities';
export const KNOWLEDGE_SYNC_CHANGES_PATH = '/knowledge/v1/changes';
export const KNOWLEDGE_SYNC_PUSH_PATH = '/knowledge/v1/push';
export const KNOWLEDGE_SYNC_ENV_TOKEN = 'MC_AGENT_KNOWLEDGE_TOKEN';

const DEFAULT_TIMEOUT_MS = 6_000;
const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_RETENTION_DAYS = 90;
const MAX_PUSH_CHUNK = 100;

export interface KnowledgeServerCapabilities {
  readonly serverId: string;
  readonly serverEpoch: string;
  readonly worldId: string;
  readonly mcVersion: string;
  readonly modpackFingerprint: string;
  readonly loadedModsCount: number;
  readonly modListComplete: boolean;
  readonly collections: readonly SyncCollection[];
  readonly watermarks: Readonly<Record<string, number>>;
  readonly tombstoneRetentionDays: number;
  readonly maxBatchSize: number;
  readonly authRequired: boolean;
}

export interface CollectionSyncStats {
  readonly collection: SyncCollection;
  readonly pushedItems: number;
  readonly pushedTombstones: number;
  readonly pulledItems: number;
  readonly pulledTombstones: number;
  readonly appliedItems: number;
  readonly mergedItems: number;
  readonly appliedTombstones: number;
  readonly blockedByTombstone: number;
  readonly skippedIncompatible: number;
  readonly skippedWrongScope: number;
  readonly lastPulledSeq: number;
}

export interface KnowledgeSyncResult {
  readonly ok: boolean;
  readonly status: 'synced' | 'unsupported' | 'unreachable' | 'disabled' | 'busy' | 'error';
  readonly reason?: string;
  readonly serverId?: string;
  readonly worldId?: string;
  readonly modpackFingerprint?: string;
  readonly collections: readonly CollectionSyncStats[];
}

export interface CompatKnowledgeSyncDeps {
  readonly http: HttpClientPort;
  readonly clock: ClockPort;
  readonly env?: EnvPort;
  readonly logger?: LoggerPort;
  readonly baseUrl?: string;
  readonly discover?: () => Promise<string | null>;
  readonly authToken?: string;
  readonly timeoutMs?: number;
  readonly clientId: string;
  readonly serverKey: string;
  readonly dimension: string;
  readonly worldId?: string;
  readonly memoryRepository: MemoryRepository;
  readonly syncRepository: KnowledgeSyncRepository;
  readonly atlasRepository?: AtlasRepository | null;
  readonly presetRepository?: PresetRepository | null;
  readonly getModContext: () => Partial<ServerModContext>;
  readonly onApplied?: (collection: SyncCollection, count: number) => void;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(obj: JsonRecord, key: string, fallback = ''): string {
  const v = obj[key];
  return typeof v === 'string' ? v.trim() : fallback;
}

function readNumber(obj: JsonRecord, key: string, fallback = 0): number {
  const v = obj[key];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'unknown error';
}

function parseCapabilities(raw: unknown): KnowledgeServerCapabilities | null {
  if (!isRecord(raw)) return null;
  if (raw['ok'] !== true || raw['source'] !== 'adapter-mod') return null;
  if (raw['schemaVersion'] !== 1) return null;
  const serverId = readString(raw, 'serverId');
  const worldId = readString(raw, 'worldId');
  if (!serverId) return null;
  const rawCols = Array.isArray(raw['collections']) ? raw['collections'] : [];
  const collections: SyncCollection[] = [];
  for (const c of rawCols) {
    if (typeof c === 'string' && SYNC_COLLECTIONS.includes(c as SyncCollection)) {
      collections.push(c as SyncCollection);
    }
  }
  if (collections.length === 0) return null;
  const rawWm = isRecord(raw['watermarks']) ? raw['watermarks'] : {};
  const watermarks: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawWm)) {
    if (typeof v === 'number' && Number.isFinite(v)) watermarks[k] = Math.max(0, Math.trunc(v));
  }
  return {
    serverId,
    serverEpoch: readString(raw, 'serverEpoch'),
    worldId,
    mcVersion: readString(raw, 'mcVersion', '1.21.1'),
    modpackFingerprint: readString(raw, 'modpackFingerprint'),
    loadedModsCount: Math.max(0, Math.trunc(readNumber(raw, 'loadedModsCount', 0))),
    modListComplete: raw['modListComplete'] === true,
    collections,
    watermarks,
    tombstoneRetentionDays: Math.max(7, Math.trunc(readNumber(raw, 'tombstoneRetentionDays', DEFAULT_RETENTION_DAYS))),
    maxBatchSize: Math.max(16, Math.min(500, Math.trunc(readNumber(raw, 'maxBatchSize', DEFAULT_BATCH_SIZE)))),
    authRequired: raw['authRequired'] === true,
  };
}

function parseIncomingEnvelope(raw: unknown, collection: SyncCollection): SyncItemEnvelope | null {
  if (!isRecord(raw)) return null;
  const key = readString(raw, 'key');
  const data = isRecord(raw['data']) ? raw['data'] : null;
  if (!key || !data) return null;
  const portability = normalizePortability(raw['portability'])
    ?? (WORLD_LOCAL_COLLECTIONS.has(collection) ? 'world' : 'server');
  const updatedAt = readString(raw, 'updatedAt');
  const syncSeqRaw = readNumber(raw, 'syncSeq', 0);
  const sourceServer = readString(raw, 'sourceServer');
  const sourceWorldId = readString(raw, 'sourceWorldId');
  const mcVersion = readString(raw, 'mcVersion');
  const modpackFingerprint = readString(raw, 'modpackFingerprint');
  const updatedBy = readString(raw, 'updatedBy');
  const recreatedAfter = readString(raw, 'recreatedAfter');
  return {
    collection,
    key,
    revision: Math.max(1, Math.trunc(readNumber(raw, 'revision', 1))),
    updatedAt: updatedAt || new Date(0).toISOString(),
    ...(updatedBy ? { updatedBy } : {}),
    portability,
    ...(typeof raw['explicitPortability'] === 'boolean' ? { explicitPortability: raw['explicitPortability'] } : {}),
    relatedMods: normalizeModIdList(raw['relatedMods']),
    ...(sourceServer ? { sourceServer } : {}),
    ...(sourceWorldId ? { sourceWorldId } : {}),
    ...(mcVersion ? { mcVersion } : {}),
    ...(modpackFingerprint ? { modpackFingerprint } : {}),
    ...(recreatedAfter ? { recreatedAfter } : {}),
    ...(syncSeqRaw > 0 ? { syncSeq: Math.trunc(syncSeqRaw) } : {}),
    data,
  };
}

function parseIncomingTombstone(raw: unknown, collection: SyncCollection): TombstoneRecord | null {
  if (!isRecord(raw)) return null;
  const key = readString(raw, 'key');
  const deletedAt = readString(raw, 'deletedAt');
  if (!key || !deletedAt) return null;
  const portability = normalizePortability(raw['portability']);
  const syncSeqRaw = readNumber(raw, 'syncSeq', 0);
  const scopeKey = readString(raw, 'scopeKey');
  const sourceServer = readString(raw, 'sourceServer');
  const sourceWorldId = readString(raw, 'sourceWorldId');
  const deletedBy = readString(raw, 'deletedBy');
  const reason = readString(raw, 'reason');
  return {
    collection,
    key,
    ...(scopeKey ? { scopeKey } : {}),
    ...(sourceServer ? { sourceServer } : {}),
    ...(sourceWorldId ? { sourceWorldId } : {}),
    ...(portability ? { portability } : {}),
    revision: Math.max(1, Math.trunc(readNumber(raw, 'revision', 1))),
    deletedAt,
    ...(deletedBy ? { deletedBy } : {}),
    ...(reason ? { reason } : {}),
    ...(syncSeqRaw > 0 ? { syncSeq: Math.trunc(syncSeqRaw) } : {}),
  };
}

function readHotspotSyncMeta(record: AtlasHotspotRecord): {
  revision: number;
  updatedBy?: string;
  sourceServer?: string;
  sourceWorldId?: string;
  mcVersion?: string;
  modpackFingerprint?: string;
  recreatedAfter?: string;
} {
  const rawMeta = record.metadata['_sync'];
  if (!isRecord(rawMeta)) return { revision: 1 };
  const updatedBy = readString(rawMeta, 'updatedBy');
  const sourceServer = readString(rawMeta, 'sourceServer');
  const sourceWorldId = readString(rawMeta, 'sourceWorldId');
  const mcVersion = readString(rawMeta, 'mcVersion');
  const modpackFingerprint = readString(rawMeta, 'modpackFingerprint');
  const recreatedAfter = readString(rawMeta, 'recreatedAfter');
  return {
    revision: Math.max(1, Math.trunc(readNumber(rawMeta, 'revision', 1))),
    ...(updatedBy ? { updatedBy } : {}),
    ...(sourceServer ? { sourceServer } : {}),
    ...(sourceWorldId ? { sourceWorldId } : {}),
    ...(mcVersion ? { mcVersion } : {}),
    ...(modpackFingerprint ? { modpackFingerprint } : {}),
    ...(recreatedAfter ? { recreatedAfter } : {}),
  };
}

function readPresetSyncMeta(preset: PresetManifest): {
  portability?: KnowledgePortability;
  relatedMods: string[];
  explicitPortability: boolean;
  revision: number;
  updatedBy?: string;
  sourceServer?: string;
  sourceWorldId?: string;
  mcVersion?: string;
  modpackFingerprint?: string;
  recreatedAfter?: string;
} {
  const rawMeta = isRecord(preset.metadata) ? preset.metadata['_sync'] : undefined;
  const metaRec = isRecord(rawMeta) ? rawMeta : {};
  const portability = normalizePortability(metaRec['portability']);
  const updatedBy = readString(metaRec, 'updatedBy');
  const sourceServer = readString(metaRec, 'sourceServer');
  const sourceWorldId = readString(metaRec, 'sourceWorldId');
  const mcVersion = readString(metaRec, 'mcVersion');
  const modpackFingerprint = readString(metaRec, 'modpackFingerprint');
  const recreatedAfter = readString(metaRec, 'recreatedAfter');
  return {
    ...(portability ? { portability } : {}),
    relatedMods: normalizeModIdList(metaRec['relatedMods']),
    explicitPortability: metaRec['explicitPortability'] === true,
    revision: Math.max(1, Math.trunc(readNumber(metaRec, 'revision', preset.version))),
    ...(updatedBy ? { updatedBy } : {}),
    ...(sourceServer ? { sourceServer } : {}),
    ...(sourceWorldId ? { sourceWorldId } : {}),
    ...(mcVersion ? { mcVersion } : {}),
    ...(modpackFingerprint ? { modpackFingerprint } : {}),
    ...(recreatedAfter ? { recreatedAfter } : {}),
  };
}

function mergeHotspotRecords(existing: AtlasHotspotRecord, incoming: AtlasHotspotRecord): AtlasHotspotRecord {
  const exMeta = readHotspotSyncMeta(existing);
  const inMeta = readHotspotSyncMeta(incoming);
  const cmp = compareVersions(
    { revision: inMeta.revision, updatedAt: incoming.updatedAt, updatedBy: inMeta.updatedBy ?? '' },
    { revision: exMeta.revision, updatedAt: existing.updatedAt, updatedBy: exMeta.updatedBy ?? '' },
  );
  const winner = cmp >= 0 ? incoming : existing;
  const loser = cmp >= 0 ? existing : incoming;
  const maxRev = Math.max(exMeta.revision, inMeta.revision);
  const evidenceSeen = new Set<string>();
  const evidence: AtlasHotspotRecord['evidence'][number][] = [];
  for (const item of [...winner.evidence, ...loser.evidence]) {
    const sig = JSON.stringify(item);
    if (!evidenceSeen.has(sig) && evidence.length < 50) {
      evidenceSeen.add(sig);
      evidence.push(item);
    }
  }
  const winSync = isRecord(winner.metadata['_sync']) ? winner.metadata['_sync'] : {};
  return {
    ...winner,
    scopeKey: existing.scopeKey,
    id: existing.id,
    evidence,
    firstSeen: minIso(existing.firstSeen, incoming.firstSeen) || winner.firstSeen,
    lastSeen: maxIso(existing.lastSeen, incoming.lastSeen) || winner.lastSeen,
    updatedAt: maxIso(existing.updatedAt, incoming.updatedAt) || winner.updatedAt,
    metadata: {
      ...loser.metadata,
      ...winner.metadata,
      _sync: {
        ...winSync,
        revision: maxRev,
      },
    },
  };
}

function mergePresetManifests(existing: PresetManifest, incoming: PresetManifest): PresetManifest {
  const exMeta = readPresetSyncMeta(existing);
  const inMeta = readPresetSyncMeta(incoming);
  const cmp = compareVersions(
    { revision: inMeta.revision, updatedAt: incoming.updatedAt, updatedBy: inMeta.updatedBy ?? '' },
    { revision: exMeta.revision, updatedAt: existing.updatedAt, updatedBy: exMeta.updatedBy ?? '' },
  );
  const winner = cmp >= 0 ? incoming : existing;
  const loser = cmp >= 0 ? existing : incoming;
  const maxRev = Math.max(exMeta.revision, inMeta.revision);
  const relatedMods = normalizeModIdList([...exMeta.relatedMods, ...inMeta.relatedMods]);
  const winMeta = isRecord(winner.metadata) ? winner.metadata : {};
  const winSync = isRecord(winMeta['_sync']) ? winMeta['_sync'] : {};
  return {
    ...winner,
    version: Math.max(existing.version, incoming.version),
    tags: unionStringList(winner.tags, loser.tags),
    createdAt: minIso(existing.createdAt, incoming.createdAt) || winner.createdAt,
    updatedAt: maxIso(existing.updatedAt, incoming.updatedAt) || winner.updatedAt,
    metadata: {
      ...winMeta,
      _sync: {
        ...winSync,
        revision: maxRev,
        relatedMods,
      },
    },
  };
}

export class CompatKnowledgeSyncClient {
  private readonly deps: CompatKnowledgeSyncDeps;
  private readonly timeoutMs: number;
  private readonly authToken: string;
  private resolvedBaseUrl: string | null = null;
  private unsupportedForSession = false;
  private lastCapabilities: KnowledgeServerCapabilities | null = null;
  private syncing = false;

  constructor(deps: CompatKnowledgeSyncDeps) {
    this.deps = deps;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.authToken = (deps.authToken ?? deps.env?.get(KNOWLEDGE_SYNC_ENV_TOKEN) ?? '').trim();
    if (deps.baseUrl) {
      this.resolvedBaseUrl = normalizeCompatContextBaseUrl(deps.baseUrl);
    }
  }

  get capabilities(): KnowledgeServerCapabilities | null {
    return this.lastCapabilities;
  }

  get isUnsupported(): boolean {
    return this.unsupportedForSession;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = { accept: 'application/json', ...(extra ?? {}) };
    if (this.authToken) out['authorization'] = `Bearer ${this.authToken}`;
    return out;
  }

  private async resolveBaseUrl(): Promise<string | null> {
    if (this.resolvedBaseUrl) return this.resolvedBaseUrl;
    if (this.deps.discover) {
      try {
        const discovered = await this.deps.discover();
        if (discovered) {
          const normalized = normalizeCompatContextBaseUrl(discovered);
          if (normalized) {
            this.resolvedBaseUrl = normalized;
            return normalized;
          }
        }
      } catch (error: unknown) {
        this.deps.logger?.debug('knowledge-sync: bridge discovery failed', { error: errorMessage(error) });
      }
    }
    const envUrl = (this.deps.env?.get('MC_AGENT_ADAPTER_CONTEXT_URL')?.trim() ?? '')
      || (this.deps.env?.get('MC_AGENT_LUA_URL')?.trim() ?? '');
    if (envUrl) {
      const normalized = normalizeCompatContextBaseUrl(envUrl);
      if (normalized) {
        this.resolvedBaseUrl = normalized;
        return normalized;
      }
    }
    const envPort = this.deps.env?.get('MC_AGENT_LUA_PORT')?.trim() ?? '';
    if (/^\d{1,5}$/.test(envPort)) {
      const port = Number(envPort);
      if (port >= 1 && port <= 65_535) {
        this.resolvedBaseUrl = `http://127.0.0.1:${port}`;
        return this.resolvedBaseUrl;
      }
    }
    return null;
  }

  private localScope(dimension?: string, worldId?: string): MemoryScope {
    const dim = (dimension ?? this.deps.dimension).trim().toLowerCase().replace(/^minecraft:/, '') || 'overworld';
    const wid = worldId ?? this.deps.worldId;
    return wid
      ? { serverKey: this.deps.serverKey, dimension: dim, worldId: wid }
      : { serverKey: this.deps.serverKey, dimension: dim };
  }

  private presetScopeKey(dimension?: string): string {
    const dim = (dimension ?? this.deps.dimension).trim().toLowerCase().replace(/^minecraft:/, '') || 'overworld';
    return `${this.deps.serverKey}|${dim}`;
  }

  private matchesCurrentServer(server: string | undefined, caps: KnowledgeServerCapabilities): boolean {
    if (!server) return true;
    if (server === caps.serverId) return true;
    const keyLower = this.deps.serverKey.trim().toLowerCase();
    return keyLower !== '' && server.trim().toLowerCase() === keyLower;
  }

  private matchesCurrentWorld(worldId: string | undefined, caps: KnowledgeServerCapabilities): boolean {
    if (!worldId) return true;
    if (caps.worldId && worldId === caps.worldId) return true;
    if (this.deps.worldId && worldId === this.deps.worldId) return true;
    return !caps.worldId;
  }

  private canonicalSourceServer(
    sourceServer: string | undefined,
    caps: KnowledgeServerCapabilities,
  ): string {
    if (!sourceServer || this.matchesCurrentServer(sourceServer, caps)) {
      return caps.serverId;
    }
    return sourceServer;
  }

  private canonicalSourceWorldId(
    sourceWorldId: string | undefined,
    portability: KnowledgePortability,
    caps: KnowledgeServerCapabilities,
  ): string | undefined {
    if (caps.worldId) {
      if (!sourceWorldId) {
        return portability === 'world' ? caps.worldId : undefined;
      }
      if (this.matchesCurrentWorld(sourceWorldId, caps)) {
        return caps.worldId;
      }
    }
    return sourceWorldId !== undefined && sourceWorldId !== '' ? sourceWorldId : undefined;
  }

  /** Probes `/knowledge/v1/capabilities`. Returns null on old/unsupported servers (graceful degradation). */
  async probe(): Promise<{ caps: KnowledgeServerCapabilities | null; status: 'ok' | 'unsupported' | 'unreachable' }> {
    const baseUrl = await this.resolveBaseUrl();
    if (!baseUrl) return { caps: null, status: 'unsupported' };
    try {
      const res = await this.deps.http.fetch(`${baseUrl}${KNOWLEDGE_SYNC_CAPABILITIES_PATH}`, {
        method: 'GET',
        headers: this.headers(),
        timeoutMs: this.timeoutMs,
      });
      if (res.status === 404 || res.status === 405 || res.status === 501 || res.status === 503) {
        this.unsupportedForSession = true;
        return { caps: null, status: 'unsupported' };
      }
      if (!res.ok) {
        return { caps: null, status: 'unreachable' };
      }
      const raw = await res.json();
      const caps = parseCapabilities(raw);
      if (!caps) {
        this.unsupportedForSession = true;
        return { caps: null, status: 'unsupported' };
      }
      this.lastCapabilities = caps;
      this.unsupportedForSession = false;
      return { caps, status: 'ok' };
    } catch (error: unknown) {
      this.deps.logger?.debug('knowledge-sync: capabilities probe failed', { error: errorMessage(error) });
      return { caps: null, status: 'unreachable' };
    }
  }

  /**
   * Executes one full incremental bidirectional sync cycle:
   *  1) Probe capabilities (gracefully skips old/non-compat servers)
   *  2) Prune locally expired tombstones beyond server retention window
   *  3) For each supported collection: PULL incremental changes -> PUSH dirty local changes/tombstones
   */
  async syncOnce(): Promise<KnowledgeSyncResult> {
    if (this.syncing) return { ok: true, status: 'busy', collections: [] };
    if (this.unsupportedForSession) {
      return { ok: true, status: 'unsupported', reason: 'cached_unsupported', collections: [] };
    }
    this.syncing = true;
    try {
      const probed = await this.probe();
      if (probed.caps === null) {
        return {
          ok: true,
          status: probed.status === 'unsupported' ? 'unsupported' : 'unreachable',
          reason: probed.status === 'unsupported' ? 'server_missing_knowledge_sync_api' : 'bridge_unreachable',
          collections: [],
        };
      }
      const caps = probed.caps;
      const baseUrl = this.resolvedBaseUrl;
      if (!baseUrl) {
        return { ok: true, status: 'unsupported', reason: 'no_base_url', collections: [] };
      }

      // Prune ancient local tombstones past retention boundary.
      const cutoffIso = new Date(this.deps.clock.nowMs() - caps.tombstoneRetentionDays * 86_400_000).toISOString();
      await this.deps.syncRepository.pruneTombstonesOlderThan(cutoffIso).catch(() => 0);

      const modCtx = this.buildServerContext(caps);
      const stats: CollectionSyncStats[] = [];
      for (const collection of caps.collections) {
        try {
          const colStats = await this.syncCollection(baseUrl, caps, modCtx, collection);
          stats.push(colStats);
        } catch (error: unknown) {
          this.deps.logger?.warn(`knowledge-sync: collection "${collection}" sync failed`, {
            error: errorMessage(error),
          });
        }
      }
      return {
        ok: true,
        status: 'synced',
        serverId: caps.serverId,
        worldId: caps.worldId,
        modpackFingerprint: caps.modpackFingerprint,
        collections: stats,
      };
    } catch (error: unknown) {
      this.deps.logger?.debug('knowledge-sync: sync cycle failed', { error: errorMessage(error) });
      return { ok: false, status: 'error', reason: errorMessage(error), collections: [] };
    } finally {
      this.syncing = false;
    }
  }

  private buildServerContext(caps: KnowledgeServerCapabilities): ServerModContext {
    const dynamic = this.deps.getModContext();
    const worldId = caps.worldId || this.deps.worldId;
    const modpackFingerprint = caps.modpackFingerprint || dynamic.modpackFingerprint;
    return {
      serverKey: this.deps.serverKey,
      serverId: caps.serverId,
      ...(worldId !== undefined && worldId !== '' ? { worldId } : {}),
      dimension: this.deps.dimension,
      mcVersion: caps.mcVersion,
      ...(modpackFingerprint !== undefined && modpackFingerprint !== '' ? { modpackFingerprint } : {}),
      loadedMods: dynamic.loadedMods ?? null,
      modListComplete: dynamic.modListComplete ?? caps.modListComplete,
    };
  }

  private async syncCollection(
    baseUrl: string,
    caps: KnowledgeServerCapabilities,
    modCtx: ServerModContext,
    collection: SyncCollection,
  ): Promise<CollectionSyncStats> {
    const stateWorldId = WORLD_LOCAL_COLLECTIONS.has(collection) ? caps.worldId : '';
    const existingState = await this.deps.syncRepository.getSyncState(caps.serverId, stateWorldId, collection);
    const epochChanged = Boolean(
      existingState?.serverEpoch && caps.serverEpoch && existingState.serverEpoch !== caps.serverEpoch,
    );
    let lastPulledSeq = existingState?.lastPulledSeq ?? 0;
    const pushedWatermarks: Record<string, PushedItemWatermark> = {
      ...(existingState?.pushedWatermarks ?? {}),
    };
    let compactedBeforeSeq = existingState?.compactedBeforeSeq ?? 0;
    let compactedBeforeAt = existingState?.compactedBeforeAt;

    let pulledItems = 0;
    let pulledTombstones = 0;
    let appliedItems = 0;
    let mergedItems = 0;
    let appliedTombstones = 0;
    let blockedByTombstone = 0;
    let skippedIncompatible = 0;
    let skippedWrongScope = 0;

    // 1) PULL incremental changes (server -> local)
    const serverLatest = caps.watermarks[collection] ?? 0;
    if (epochChanged && lastPulledSeq > serverLatest) {
      // Server restarted with a reset/lower watermark; reset pull cursor safely.
      lastPulledSeq = 0;
    }
    const batchSize = Math.min(DEFAULT_BATCH_SIZE, caps.maxBatchSize);
    for (let pageIdx = 0; pageIdx < 25; pageIdx += 1) {
      const qs = new URLSearchParams({
        collection,
        sinceSeq: String(lastPulledSeq),
        limit: String(batchSize),
        ...(WORLD_LOCAL_COLLECTIONS.has(collection) && caps.worldId ? { worldId: caps.worldId } : {}),
      });
      const res = await this.deps.http.fetch(`${baseUrl}${KNOWLEDGE_SYNC_CHANGES_PATH}?${qs.toString()}`, {
        method: 'GET',
        headers: this.headers(),
        timeoutMs: this.timeoutMs,
      });
      if (!res.ok) break;
      const body = await res.json();
      if (!isRecord(body) || body['ok'] !== true) break;

      const compSeq = Math.max(0, Math.trunc(readNumber(body, 'compactedBeforeSeq', compactedBeforeSeq)));
      const compAtRaw = readString(body, 'compactedBeforeAt');
      if (compSeq > compactedBeforeSeq) compactedBeforeSeq = compSeq;
      if (compAtRaw) compactedBeforeAt = compAtRaw;

      const rawTombs = Array.isArray(body['tombstones']) ? body['tombstones'] : [];
      for (const rawTomb of rawTombs) {
        const tomb = parseIncomingTombstone(rawTomb, collection);
        if (!tomb) continue;
        pulledTombstones += 1;
        const applied = await this.applyRemoteTombstone(collection, tomb, caps);
        if (applied) {
          appliedTombstones += 1;
          pushedWatermarks[tomb.key] = { revision: tomb.revision, updatedAt: tomb.deletedAt, tombstone: true };
        }
      }

      const rawItems = Array.isArray(body['items']) ? body['items'] : [];
      for (const rawItem of rawItems) {
        const env = parseIncomingEnvelope(rawItem, collection);
        if (!env) continue;
        pulledItems += 1;
        const outcome = await this.applyRemoteItem(collection, env, caps, modCtx);
        if (outcome === 'applied') {
          appliedItems += 1;
          pushedWatermarks[env.key] = { revision: env.revision, updatedAt: env.updatedAt };
        } else if (outcome === 'merged') {
          mergedItems += 1;
          pushedWatermarks[env.key] = { revision: env.revision, updatedAt: env.updatedAt };
        } else if (outcome === 'blocked_tombstone') {
          blockedByTombstone += 1;
        } else if (outcome === 'incompatible') {
          skippedIncompatible += 1;
        } else if (outcome === 'wrong_scope') {
          skippedWrongScope += 1;
        }
      }

      const nextSeq = Math.max(lastPulledSeq, Math.trunc(readNumber(body, 'nextSeq', lastPulledSeq)));
      lastPulledSeq = nextSeq;
      if (body['hasMore'] !== true) break;
    }

    // 2) PUSH dirty local changes & tombstones (local -> server)
    const { itemsToPush, tombsToPush, skippedIncompatLocal, skippedScopeLocal } =
      await this.collectDirtyLocalChanges(collection, caps, modCtx, pushedWatermarks, compactedBeforeAt);
    skippedIncompatible += skippedIncompatLocal;
    skippedWrongScope += skippedScopeLocal;

    let pushedItems = 0;
    let pushedTombstones = 0;
    const nowIso = this.deps.clock.nowIso();

    const chunks = Math.max(
      Math.ceil(itemsToPush.length / MAX_PUSH_CHUNK),
      Math.ceil(tombsToPush.length / MAX_PUSH_CHUNK),
    );
    for (let i = 0; i < chunks; i += 1) {
      const itemChunk = itemsToPush.slice(i * MAX_PUSH_CHUNK, (i + 1) * MAX_PUSH_CHUNK);
      const tombChunk = tombsToPush.slice(i * MAX_PUSH_CHUNK, (i + 1) * MAX_PUSH_CHUNK);
      if (itemChunk.length === 0 && tombChunk.length === 0) continue;

      const payload = {
        collection,
        clientId: this.deps.clientId,
        serverId: caps.serverId,
        worldId: caps.worldId,
        items: itemChunk,
        tombstones: tombChunk,
      };
      const res = await this.deps.http.fetch(`${baseUrl}${KNOWLEDGE_SYNC_PUSH_PATH}`, {
        method: 'POST',
        headers: this.headers({ 'content-type': 'application/json' }),
        body: JSON.stringify(payload),
        timeoutMs: this.timeoutMs,
      });
      if (!res.ok) break;
      const body = await res.json();
      if (!isRecord(body) || body['ok'] !== true) break;

      const pushCompSeq = Math.max(0, Math.trunc(readNumber(body, 'compactedBeforeSeq', compactedBeforeSeq)));
      const pushCompAtRaw = readString(body, 'compactedBeforeAt');
      if (pushCompSeq > compactedBeforeSeq) compactedBeforeSeq = pushCompSeq;
      if (pushCompAtRaw) compactedBeforeAt = pushCompAtRaw;

      const results = Array.isArray(body['results']) ? body['results'] : [];
      const itemByKey = new Map(itemChunk.map((it) => [it.key, it]));
      const tombByKey = new Map(tombChunk.map((t) => [t.key, t]));
      let chunkAccepted = 0;
      let chunkTombAccepted = 0;
      let chunkRejected = 0;
      for (const rawRes of results) {
        if (!isRecord(rawRes)) continue;
        const k = readString(rawRes, 'key');
        const st = readString(rawRes, 'status');
        if (!k) continue;
        if (st === 'accepted' || st === 'skipped' || st === 'merged') {
          chunkAccepted += 1;
          const sent = itemByKey.get(k);
          if (sent) {
            pushedWatermarks[k] = { revision: sent.revision, updatedAt: sent.updatedAt };
          }
          if (st === 'merged' && isRecord(rawRes['merged'])) {
            const mergedEnv = parseIncomingEnvelope(rawRes['merged'], collection);
            if (mergedEnv) {
              await this.applyRemoteItem(collection, mergedEnv, caps, modCtx);
              pushedWatermarks[k] = { revision: mergedEnv.revision, updatedAt: mergedEnv.updatedAt };
              mergedItems += 1;
            }
          }
        } else if (st === 'tombstone_applied' || st === 'tombstone_skipped') {
          chunkTombAccepted += 1;
          const sentTomb = tombByKey.get(k);
          if (sentTomb) {
            pushedWatermarks[k] = { revision: sentTomb.revision, updatedAt: sentTomb.deletedAt, tombstone: true };
          }
        } else if (st === 'rejected_wrong_scope') {
          skippedWrongScope += 1;
          chunkRejected += 1;
        } else if (st === 'rejected_incompatible_mod') {
          skippedIncompatible += 1;
          chunkRejected += 1;
        } else if (st === 'rejected_pre_compaction') {
          chunkRejected += 1;
        }
      }
      pushedItems += results.length > 0 ? chunkAccepted : itemChunk.length;
      pushedTombstones += results.length > 0 ? chunkTombAccepted : tombChunk.length;
      if (chunkRejected > 0) {
        this.deps.logger?.warn(`knowledge-sync: server rejected ${chunkRejected} "${collection}" item(s)`, {
          collection,
          serverId: caps.serverId,
          skippedWrongScope,
          skippedIncompatible,
        });
      }

      // Apply authoritative conflicts returned by server (e.g. server tombstone blocked our stale live item).
      const conflicts = Array.isArray(body['conflicts']) ? body['conflicts'] : [];
      for (const rawConflict of conflicts) {
        if (!isRecord(rawConflict)) continue;
        const reason = readString(rawConflict, 'reason');
        const auth = rawConflict['authoritative'];
        if (reason === 'blocked_by_tombstone') {
          const tomb = parseIncomingTombstone(auth, collection);
          if (tomb) {
            await this.applyRemoteTombstone(collection, tomb, caps);
            pushedWatermarks[tomb.key] = { revision: tomb.revision, updatedAt: tomb.deletedAt, tombstone: true };
            blockedByTombstone += 1;
          }
        } else if (reason === 'live_newer_than_tombstone') {
          const env = parseIncomingEnvelope(auth, collection);
          if (env) {
            await this.applyRemoteItem(collection, env, caps, modCtx);
            pushedWatermarks[env.key] = { revision: env.revision, updatedAt: env.updatedAt };
            appliedItems += 1;
          }
        }
      }

      const latestSeq = Math.trunc(readNumber(body, 'latestSeq', lastPulledSeq));
      if (latestSeq > lastPulledSeq && pushedTombstones === 0 && conflicts.length === 0) {
        // Only advance lastPulledSeq via pulls so we never skip unseen concurrent writes from other bots.
      }
    }

    const updatedState: KnowledgeSyncStateRecord = {
      serverId: caps.serverId,
      worldId: stateWorldId,
      collection,
      lastPulledSeq,
      ...(pushedItems > 0 || pushedTombstones > 0
        ? { lastPushedAt: nowIso }
        : existingState?.lastPushedAt !== undefined ? { lastPushedAt: existingState.lastPushedAt } : {}),
      serverEpoch: caps.serverEpoch,
      compactedBeforeSeq,
      ...(compactedBeforeAt ? { compactedBeforeAt } : {}),
      modpackFingerprint: caps.modpackFingerprint,
      pushedWatermarks,
      updatedAt: nowIso,
    };
    await this.deps.syncRepository.upsertSyncState(updatedState);

    const changedCount = appliedItems + mergedItems + appliedTombstones;
    if (changedCount > 0 && this.deps.onApplied) {
      try {
        this.deps.onApplied(collection, changedCount);
      } catch {
        // callback must never fail sync
      }
    }

    return {
      collection,
      pushedItems,
      pushedTombstones,
      pulledItems,
      pulledTombstones,
      appliedItems,
      mergedItems,
      appliedTombstones,
      blockedByTombstone,
      skippedIncompatible,
      skippedWrongScope,
      lastPulledSeq,
    };
  }

  private async applyRemoteTombstone(
    collection: SyncCollection,
    tomb: TombstoneRecord,
    caps: KnowledgeServerCapabilities,
  ): Promise<boolean> {
    if (WORLD_LOCAL_COLLECTIONS.has(collection)) {
      if (tomb.sourceServer && tomb.sourceServer !== caps.serverId) return false;
      if (tomb.sourceWorldId && caps.worldId && tomb.sourceWorldId !== caps.worldId) return false;
    }

    const localTomb = await this.deps.syncRepository.getTombstone(collection, tomb.key);
    if (localTomb && compareTombstones(tomb, localTomb) <= 0) return false;

    if (collection === 'experiences') {
      const existing = await this.deps.memoryRepository.getExperience(tomb.key);
      if (existing && !tombstoneWins({ revision: existing.revision ?? 1, updatedAt: existing.updatedAt ?? '' }, tomb)) {
        return false;
      }
      await this.deps.syncRepository.upsertTombstone(tomb);
      if (existing) await this.deps.memoryRepository.deleteExperiences([tomb.key]);
      return true;
    }

    if (collection === 'world_entries') {
      const { dimension, key } = parseWorldLocalSyncKey(tomb.key);
      const scope = this.localScope(dimension);
      const sk = perceptionScopeKey(scope);
      const entries = await this.deps.memoryRepository.listWorldEntries(sk);
      const existing = entries.find((e) => e.key === key);
      if (existing && !tombstoneWins({ revision: existing.revision ?? 1, updatedAt: existing.updatedAt }, tomb)) {
        return false;
      }
      await this.deps.syncRepository.upsertTombstone(tomb);
      if (existing) await this.deps.memoryRepository.deleteWorldEntries(sk, [key]);
      return true;
    }

    if (collection === 'atlas_hotspots' && this.deps.atlasRepository) {
      const { dimension, key } = parseWorldLocalSyncKey(tomb.key);
      const sk = perceptionScopeKey(this.localScope(dimension));
      const existing = await this.deps.atlasRepository.getHotspot(sk, key);
      if (existing) {
        const meta = readHotspotSyncMeta(existing);
        if (!tombstoneWins({ revision: meta.revision, updatedAt: existing.updatedAt }, tomb)) return false;
      }
      await this.deps.syncRepository.upsertTombstone(tomb);
      if (existing) await this.deps.atlasRepository.deleteHotspots(sk, [key]);
      return true;
    }

    if (collection === 'presets' && this.deps.presetRepository) {
      const sk = this.presetScopeKey();
      const existing = await this.deps.presetRepository.get(sk, tomb.key);
      if (existing) {
        const meta = readPresetSyncMeta(existing);
        if (!tombstoneWins({ revision: meta.revision, updatedAt: existing.updatedAt }, tomb)) return false;
      }
      await this.deps.syncRepository.upsertTombstone(tomb);
      if (existing) await this.deps.presetRepository.delete(sk, tomb.key);
      return true;
    }

    await this.deps.syncRepository.upsertTombstone(tomb);
    return true;
  }

  private async applyRemoteItem(
    collection: SyncCollection,
    env: SyncItemEnvelope,
    caps: KnowledgeServerCapabilities,
    modCtx: ServerModContext,
  ): Promise<'applied' | 'merged' | 'skipped' | 'blocked_tombstone' | 'incompatible' | 'wrong_scope'> {
    // Scope isolation guard on pull
    if (WORLD_LOCAL_COLLECTIONS.has(collection)) {
      if (env.sourceServer && env.sourceServer !== caps.serverId) return 'wrong_scope';
      if (env.sourceWorldId && caps.worldId && env.sourceWorldId !== caps.worldId) return 'wrong_scope';
    } else if (env.portability === 'world') {
      if (!this.matchesCurrentServer(env.sourceServer, caps)) return 'wrong_scope';
      if (!this.matchesCurrentWorld(env.sourceWorldId, caps)) return 'wrong_scope';
    } else if (env.portability === 'server') {
      if (!this.matchesCurrentServer(env.sourceServer, caps)) return 'wrong_scope';
    }

    // Check mod compatibility on pull (don't silently activate mod-dependent knowledge missing required mods)
    if (env.portability === 'mod' && modCtx.loadedMods !== null && modCtx.modListComplete) {
      const missing = env.relatedMods.filter((m) => !modCtx.loadedMods?.has(m));
      if (missing.length > 0) return 'incompatible';
    }

    // Tombstone check
    const tomb = await this.deps.syncRepository.getTombstone(collection, env.key);
    if (tomb) {
      if (tombstoneWins({ revision: env.revision, updatedAt: env.updatedAt }, tomb)) {
        return 'blocked_tombstone';
      }
      // Strictly newer live record (same-key rebuild) clears local tombstone.
      await this.deps.syncRepository.deleteTombstone(collection, env.key);
    }

    if (collection === 'experiences') {
      const incoming = env.data as unknown as ExperienceRecord;
      const normalizedIncoming: ExperienceRecord = {
        ...incoming,
        id: env.key,
        scope: (PORTABLE_COLLECTIONS.has(collection) && (env.portability === 'vanilla' || env.portability === 'mod')
          ? { serverKey: 'global', dimension: this.deps.dimension }
          : this.localScope()),
        portability: env.portability,
        relatedMods: [...env.relatedMods],
        ...(env.explicitPortability !== undefined ? { explicitPortability: env.explicitPortability } : {}),
        ...(env.sourceServer ? { sourceServer: env.sourceServer } : {}),
        ...(env.sourceWorldId ? { sourceWorldId: env.sourceWorldId } : {}),
        ...(env.mcVersion ? { mcVersion: env.mcVersion } : {}),
        ...(env.modpackFingerprint ? { modpackFingerprint: env.modpackFingerprint } : {}),
        revision: env.revision,
        ...(env.updatedBy ? { updatedBy: env.updatedBy } : {}),
        updatedAt: env.updatedAt,
        ...(env.recreatedAfter ? { recreatedAfter: env.recreatedAfter } : {}),
      };
      delete normalizedIncoming.embedding;
      delete normalizedIncoming.embeddingModel;

      const existing = await this.deps.memoryRepository.getExperience(env.key);
      if (!existing) {
        await this.deps.memoryRepository.upsertExperience(normalizedIncoming);
        return 'applied';
      }
      const merged = mergeExperienceRecords(existing, normalizedIncoming);
      if (JSON.stringify({ ...existing, embedding: undefined }) === JSON.stringify({ ...merged, embedding: undefined })) {
        return 'skipped';
      }
      await this.deps.memoryRepository.upsertExperience(merged);
      return 'merged';
    }

    if (collection === 'world_entries') {
      const { dimension, key } = parseWorldLocalSyncKey(env.key);
      const rawEntry = env.data as unknown as WorldEntryRecord;
      const localScope = this.localScope(dimension);
      const normalizedIncoming: WorldEntryRecord = {
        ...rawEntry,
        key,
        scope: localScope,
        portability: 'world',
        relatedMods: [...env.relatedMods],
        sourceServer: caps.serverId,
        ...(caps.worldId ? { sourceWorldId: caps.worldId } : {}),
        ...(env.mcVersion ? { mcVersion: env.mcVersion } : {}),
        ...(env.modpackFingerprint ? { modpackFingerprint: env.modpackFingerprint } : {}),
        revision: env.revision,
        ...(env.updatedBy ? { updatedBy: env.updatedBy } : {}),
        updatedAt: env.updatedAt,
        ...(env.recreatedAfter ? { recreatedAfter: env.recreatedAfter } : {}),
      };
      const sk = perceptionScopeKey(localScope);
      const entries = await this.deps.memoryRepository.listWorldEntries(sk);
      const existing = entries.find((e) => e.key === key);
      if (!existing) {
        await this.deps.memoryRepository.upsertWorldEntry(normalizedIncoming);
        return 'applied';
      }
      const merged = mergeWorldEntryRecords(existing, normalizedIncoming);
      if (JSON.stringify(existing) === JSON.stringify(merged)) return 'skipped';
      await this.deps.memoryRepository.upsertWorldEntry(merged);
      return 'merged';
    }

    if (collection === 'atlas_hotspots' && this.deps.atlasRepository) {
      const { dimension, key } = parseWorldLocalSyncKey(env.key);
      const sk = perceptionScopeKey(this.localScope(dimension));
      const rawHotspot = env.data as unknown as AtlasHotspotRecord;
      const incomingMeta = isRecord(rawHotspot.metadata) ? rawHotspot.metadata : {};
      const normalizedIncoming: AtlasHotspotRecord = {
        ...rawHotspot,
        scopeKey: sk,
        id: key,
        metadata: {
          ...incomingMeta,
          _sync: {
            revision: env.revision,
            ...(env.updatedBy ? { updatedBy: env.updatedBy } : {}),
            sourceServer: caps.serverId,
            ...(caps.worldId ? { sourceWorldId: caps.worldId } : {}),
            ...(env.mcVersion ? { mcVersion: env.mcVersion } : {}),
            ...(env.modpackFingerprint ? { modpackFingerprint: env.modpackFingerprint } : {}),
            ...(env.recreatedAfter ? { recreatedAfter: env.recreatedAfter } : {}),
          },
        },
      };
      const existing = await this.deps.atlasRepository.getHotspot(sk, key);
      if (!existing) {
        await this.deps.atlasRepository.upsertHotspot(normalizedIncoming);
        return 'applied';
      }
      const merged = mergeHotspotRecords(existing, normalizedIncoming);
      if (JSON.stringify(existing) === JSON.stringify(merged)) return 'skipped';
      await this.deps.atlasRepository.upsertHotspot(merged);
      return 'merged';
    }

    if (collection === 'presets' && this.deps.presetRepository) {
      const rawPreset = env.data as unknown as PresetManifest;
      if (rawPreset.source === 'builtin') return 'skipped';
      const sk = this.presetScopeKey();
      const baseMeta = isRecord(rawPreset.metadata) ? rawPreset.metadata : {};
      const normalizedIncoming: PresetManifest = {
        ...rawPreset,
        id: env.key,
        name: env.key,
        metadata: {
          ...baseMeta,
          _sync: {
            portability: env.portability,
            relatedMods: [...env.relatedMods],
            explicitPortability: env.explicitPortability === true,
            revision: env.revision,
            ...(env.updatedBy ? { updatedBy: env.updatedBy } : {}),
            ...(env.sourceServer ? { sourceServer: env.sourceServer } : {}),
            ...(env.sourceWorldId ? { sourceWorldId: env.sourceWorldId } : {}),
            ...(env.mcVersion ? { mcVersion: env.mcVersion } : {}),
            ...(env.modpackFingerprint ? { modpackFingerprint: env.modpackFingerprint } : {}),
            ...(env.recreatedAfter ? { recreatedAfter: env.recreatedAfter } : {}),
          },
        },
      };
      const existing = await this.deps.presetRepository.get(sk, env.key);
      if (!existing) {
        await this.deps.presetRepository.upsert(sk, normalizedIncoming);
        return 'applied';
      }
      const merged = mergePresetManifests(existing, normalizedIncoming);
      if (JSON.stringify(existing) === JSON.stringify(merged)) return 'skipped';
      await this.deps.presetRepository.upsert(sk, merged);
      return 'merged';
    }

    return 'skipped';
  }

  private async collectDirtyLocalChanges(
    collection: SyncCollection,
    caps: KnowledgeServerCapabilities,
    modCtx: ServerModContext,
    acked: Readonly<Record<string, PushedItemWatermark>>,
    compactedBeforeAt: string | undefined,
  ): Promise<{
    itemsToPush: SyncItemEnvelope[];
    tombsToPush: TombstoneRecord[];
    skippedIncompatLocal: number;
    skippedScopeLocal: number;
  }> {
    const itemsToPush: SyncItemEnvelope[] = [];
    const tombsToPush: TombstoneRecord[] = [];
    let skippedIncompatLocal = 0;
    let skippedScopeLocal = 0;
    const compAtMs = parseIsoMs(compactedBeforeAt);

    const isDirtyItem = (key: string, rev: number, updatedAt: string, recreatedAfter?: string): boolean => {
      const prev = acked[key];
      if (prev && !prev.tombstone && prev.revision === rev && prev.updatedAt === updatedAt) {
        return false;
      }
      if (compAtMs > 0) {
        const uMs = parseIsoMs(updatedAt);
        const rMs = parseIsoMs(recreatedAfter);
        if (uMs > 0 && uMs <= compAtMs && rMs <= compAtMs) {
          return false;
        }
      }
      return true;
    };

    const isDirtyTomb = (t: TombstoneRecord): boolean => {
      const prev = acked[t.key];
      if (prev?.tombstone === true && prev.revision >= t.revision && parseIsoMs(prev.updatedAt) >= parseIsoMs(t.deletedAt)) {
        return false;
      }
      return true;
    };

    // Dirty tombstones (filtered by world-local isolation)
    const localTombs = await this.deps.syncRepository.listTombstones(collection);
    for (const t of localTombs) {
      if (WORLD_LOCAL_COLLECTIONS.has(collection)) {
        if (t.sourceServer && t.sourceServer !== caps.serverId && t.sourceServer !== this.deps.serverKey) continue;
        if (t.sourceWorldId && caps.worldId && t.sourceWorldId !== caps.worldId && t.sourceWorldId !== this.deps.worldId) continue;
      }
      if (!isDirtyTomb(t)) continue;
      tombsToPush.push({
        ...t,
        sourceServer: WORLD_LOCAL_COLLECTIONS.has(collection)
          ? caps.serverId
          : this.canonicalSourceServer(t.sourceServer, caps),
        ...(WORLD_LOCAL_COLLECTIONS.has(collection) && caps.worldId ? { sourceWorldId: caps.worldId } : {}),
      });
    }

    if (collection === 'experiences') {
      const entries = await this.deps.memoryRepository.listExperiences(null);
      for (const entry of entries) {
        if (entry.performance || entry.source === 'execution') continue;
        const meta = inferExperienceMeta(entry, modCtx);
        const app = evaluateApplicability(meta, entry.scope, modCtx);
        if (!app.applicable) {
          if (app.status === 'incompatible_missing_mods') skippedIncompatLocal += 1;
          else skippedScopeLocal += 1;
          continue;
        }
        // Do not blindly upload mod-dependent entries to a server whose mod list is unknown.
        if (meta.portability === 'mod' && modCtx.loadedMods === null && !this.matchesCurrentServer(meta.sourceServer, caps)) {
          skippedIncompatLocal += 1;
          continue;
        }
        const updatedAt = meta.updatedAt || this.deps.clock.nowIso();
        if (!isDirtyItem(entry.id, meta.revision, updatedAt, meta.recreatedAfter)) continue;
        const sourceServer = this.canonicalSourceServer(meta.sourceServer, caps);
        const sourceWorldId = this.canonicalSourceWorldId(meta.sourceWorldId, meta.portability, caps);
        const cleanData: JsonRecord = { ...entry };
        delete cleanData['embedding'];
        delete cleanData['embeddingModel'];
        itemsToPush.push({
          collection,
          key: entry.id,
          revision: meta.revision,
          updatedAt,
          updatedBy: meta.updatedBy ?? this.deps.clientId,
          portability: meta.portability,
          explicitPortability: meta.explicitPortability,
          relatedMods: meta.relatedMods,
          sourceServer,
          ...(sourceWorldId ? { sourceWorldId } : {}),
          mcVersion: meta.mcVersion ?? caps.mcVersion,
          modpackFingerprint: meta.modpackFingerprint ?? caps.modpackFingerprint,
          ...(meta.recreatedAfter ? { recreatedAfter: meta.recreatedAfter } : {}),
          data: cleanData,
        });
      }
    } else if (collection === 'world_entries') {
      const sk = perceptionScopeKey(this.localScope());
      const entries = await this.deps.memoryRepository.listWorldEntries(sk);
      for (const entry of entries) {
        const meta = inferWorldEntryMeta(entry, modCtx);
        const syncKey = worldLocalSyncKey(entry.scope.dimension, entry.key);
        const updatedAt = meta.updatedAt || this.deps.clock.nowIso();
        if (!isDirtyItem(syncKey, meta.revision, updatedAt, meta.recreatedAfter)) continue;
        itemsToPush.push({
          collection,
          key: syncKey,
          revision: meta.revision,
          updatedAt,
          updatedBy: meta.updatedBy ?? this.deps.clientId,
          portability: 'world',
          relatedMods: meta.relatedMods,
          sourceServer: caps.serverId,
          ...(caps.worldId ? { sourceWorldId: caps.worldId } : {}),
          mcVersion: meta.mcVersion ?? caps.mcVersion,
          modpackFingerprint: meta.modpackFingerprint ?? caps.modpackFingerprint,
          ...(meta.recreatedAfter ? { recreatedAfter: meta.recreatedAfter } : {}),
          data: { ...entry },
        });
      }
    } else if (collection === 'atlas_hotspots' && this.deps.atlasRepository) {
      const sk = perceptionScopeKey(this.localScope());
      const hotspots = await this.deps.atlasRepository.listHotspots(sk, { limit: 1000 });
      for (const hs of hotspots) {
        const meta = readHotspotSyncMeta(hs);
        const syncKey = worldLocalSyncKey(this.deps.dimension, hs.id);
        if (!isDirtyItem(syncKey, meta.revision, hs.updatedAt, meta.recreatedAfter)) continue;
        const relatedMods = extractRelatedModsFromValues([hs.label, hs.subtype, hs.metadata], undefined, modCtx.loadedMods);
        itemsToPush.push({
          collection,
          key: syncKey,
          revision: meta.revision,
          updatedAt: hs.updatedAt,
          updatedBy: meta.updatedBy ?? this.deps.clientId,
          portability: 'world',
          relatedMods,
          sourceServer: caps.serverId,
          ...(caps.worldId ? { sourceWorldId: caps.worldId } : {}),
          mcVersion: meta.mcVersion ?? caps.mcVersion,
          modpackFingerprint: meta.modpackFingerprint ?? caps.modpackFingerprint,
          ...(meta.recreatedAfter ? { recreatedAfter: meta.recreatedAfter } : {}),
          data: hs as unknown as JsonRecord,
        });
      }
    } else if (collection === 'presets' && this.deps.presetRepository) {
      const sk = this.presetScopeKey();
      const presets = await this.deps.presetRepository.list(sk);
      for (const preset of presets) {
        if (preset.source === 'builtin') continue;
        const meta = readPresetSyncMeta(preset);
        const extracted = extractRelatedModsFromValues(
          [preset.description, preset.implementation, preset.requirements],
          preset.tags,
          modCtx.loadedMods,
        );
        const relatedMods = normalizeModIdList([...meta.relatedMods, ...extracted]);
        const portability: KnowledgePortability = meta.explicitPortability && meta.portability
          ? meta.portability
          : relatedMods.length > 0
            ? 'mod'
            : (preset.tags ?? []).some((t) => t.toLowerCase() === 'vanilla' || t.toLowerCase() === 'global')
              ? 'vanilla'
              : 'server';
        const app = evaluateApplicability(
          {
            portability,
            relatedMods,
            explicitPortability: meta.explicitPortability,
            sourceServer: meta.sourceServer ?? this.deps.serverKey,
            ...(meta.sourceWorldId !== undefined ? { sourceWorldId: meta.sourceWorldId } : {}),
            revision: meta.revision,
            updatedAt: preset.updatedAt,
            inferred: !meta.explicitPortability,
          },
          { serverKey: this.deps.serverKey, dimension: this.deps.dimension },
          modCtx,
        );
        if (!app.applicable) {
          if (app.status === 'incompatible_missing_mods') skippedIncompatLocal += 1;
          else skippedScopeLocal += 1;
          continue;
        }
        if (!isDirtyItem(preset.name, meta.revision, preset.updatedAt, meta.recreatedAfter)) continue;
        const sourceServer = this.canonicalSourceServer(meta.sourceServer, caps);
        const sourceWorldId = this.canonicalSourceWorldId(meta.sourceWorldId, portability, caps);
        itemsToPush.push({
          collection,
          key: preset.name,
          revision: meta.revision,
          updatedAt: preset.updatedAt,
          updatedBy: meta.updatedBy ?? this.deps.clientId,
          portability,
          explicitPortability: meta.explicitPortability,
          relatedMods,
          sourceServer,
          ...(sourceWorldId ? { sourceWorldId } : {}),
          mcVersion: meta.mcVersion ?? caps.mcVersion,
          modpackFingerprint: meta.modpackFingerprint ?? caps.modpackFingerprint,
          ...(meta.recreatedAfter ? { recreatedAfter: meta.recreatedAfter } : {}),
          data: preset as unknown as JsonRecord,
        });
      }
    }

    return { itemsToPush, tombsToPush, skippedIncompatLocal, skippedScopeLocal };
  }
}

export function createCompatKnowledgeSyncClient(deps: CompatKnowledgeSyncDeps): CompatKnowledgeSyncClient {
  return new CompatKnowledgeSyncClient(deps);
}
