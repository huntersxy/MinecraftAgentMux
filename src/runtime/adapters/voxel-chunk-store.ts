/**
 * Persistent 3D voxel & entity chunk store backed by SQLite `atlas_cells`
 * (`layer = 'voxel_chunk'`).
 *
 * Captures every 16×16 chunk the bot passes through (including exact blockstate
 * IDs, vanilla properties, and observed entities) in compact deflate+RLE form
 * so the RTS renderer can render ANY previously visited region regardless of
 * the server's live view-distance limit, even across reconnects/restarts.
 *
 * When a requested region overlaps currently loaded chunks, live blocks and
 * live entities are captured first, persisted, and merged seamlessly with
 * historical persisted chunks.
 */
import { deflateSync, inflateSync } from 'node:zlib';
import type { AtlasCellRecord, AtlasRepository, Bounds3D } from '../../modules/perception/index.ts';
import { isAirBlockName } from '../../modules/knowledge/index.ts';
import type { ClockPort, LoggerPort } from '../../ports/index.ts';

export const ATLAS_VOXEL_CHUNK_LAYER = 'voxel_chunk';

export interface StoredVoxelEntity {
  readonly id?: number | null;
  readonly name: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yawDeg?: number;
  readonly isHostile?: boolean;
  readonly isPlayer?: boolean;
  readonly observedAt: number;
  readonly live?: boolean;
}

export interface StoredPaletteEntry {
  readonly name: string;
  readonly stateId?: number;
  readonly props?: Readonly<Record<string, string>>;
}

export interface DecodedChunkColumn {
  readonly chunkX: number;
  readonly chunkZ: number;
  readonly yMin: number;
  readonly yMax: number;
  readonly updatedAt: number;
  /** Palette index 0 is always air. */
  readonly palette: readonly StoredPaletteEntry[];
  /** Flat array indexed as `(y - yMin) * 256 + localZ * 16 + localX`. */
  readonly indices: Uint16Array;
  readonly entities: readonly StoredVoxelEntity[];
}

export interface LiveChunkCaptureResult {
  readonly chunkX: number;
  readonly chunkZ: number;
  readonly yMin: number;
  readonly yMax: number;
  readonly palette: readonly StoredPaletteEntry[];
  readonly indices: Uint16Array;
  readonly entities: readonly StoredVoxelEntity[];
}

export interface VoxelVolumeQuery {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface VoxelVolumeResult {
  readonly bounds: Bounds3D;
  readonly palette: readonly StoredPaletteEntry[];
  /** Flat array of `[x, y, z, paletteIndex]` for all non-air voxels in bounds. */
  readonly voxels: readonly (readonly [number, number, number, number])[];
  readonly entities: readonly StoredVoxelEntity[];
  readonly liveChunks: number;
  readonly cachedChunks: number;
  readonly missingChunks: number;
  readonly dataSource: 'live' | 'hybrid' | 'cached' | 'empty';
}

export interface ExploredChunkSummary {
  readonly totalChunks: number;
  readonly minChunkX: number;
  readonly maxChunkX: number;
  readonly minChunkZ: number;
  readonly maxChunkZ: number;
  readonly worldBounds: Bounds3D | null;
  readonly chunks: readonly { readonly chunkX: number; readonly chunkZ: number; readonly updatedAt: string }[];
}

export interface VoxelChunkStoreOptions {
  readonly atlas: Pick<AtlasRepository, 'upsertCells' | 'listCells'> | null;
  readonly scopeKey: string;
  readonly clock: ClockPort;
  readonly logger?: LoggerPort;
  readonly maxInMemoryChunks?: number;
}

interface EncodedChunkBlob {
  readonly v: 1;
  readonly yMin: number;
  readonly yMax: number;
  readonly palette: readonly StoredPaletteEntry[];
  /** Flat RLE pairs: `[paletteIndex, runLength, paletteIndex, runLength, ...]`. */
  readonly rle: readonly number[];
  readonly entities?: readonly StoredVoxelEntity[];
}

function chunkKey(cx: number, cz: number): string {
  return `${String(cx)},${String(cz)}`;
}

function encodeRle(indices: Uint16Array): number[] {
  const out: number[] = [];
  if (indices.length === 0) return out;
  let current = indices[0] ?? 0;
  let count = 1;
  for (let i = 1; i < indices.length; i += 1) {
    const val = indices[i] ?? 0;
    if (val === current) {
      count += 1;
    } else {
      out.push(current, count);
      current = val;
      count = 1;
    }
  }
  out.push(current, count);
  return out;
}

function decodeRle(rle: readonly number[], expectedLength: number): Uint16Array {
  const out = new Uint16Array(expectedLength);
  let cursor = 0;
  for (let i = 0; i + 1 < rle.length && cursor < expectedLength; i += 2) {
    const val = rle[i] ?? 0;
    const count = rle[i + 1] ?? 0;
    const end = Math.min(expectedLength, cursor + count);
    if (val !== 0) {
      out.fill(val, cursor, end);
    }
    cursor = end;
  }
  return out;
}

function encodeChunkToPayload(chunk: DecodedChunkColumn): Record<string, unknown> {
  const blob: EncodedChunkBlob = {
    v: 1,
    yMin: chunk.yMin,
    yMax: chunk.yMax,
    palette: chunk.palette,
    rle: encodeRle(chunk.indices),
    ...(chunk.entities.length > 0 ? { entities: chunk.entities } : {}),
  };
  const compressed = deflateSync(Buffer.from(JSON.stringify(blob), 'utf8'), { level: 4 });
  return {
    v: 1,
    yMin: chunk.yMin,
    yMax: chunk.yMax,
    updatedAt: chunk.updatedAt,
    paletteSize: chunk.palette.length,
    entityCount: chunk.entities.length,
    blobB64: compressed.toString('base64'),
  };
}

function decodeChunkFromRecord(record: AtlasCellRecord): DecodedChunkColumn | null {
  const payload = record.payload;
  const blobB64 = typeof payload['blobB64'] === 'string' ? payload['blobB64'] : null;
  if (blobB64 === null || blobB64 === '') return null;
  try {
    const json = inflateSync(Buffer.from(blobB64, 'base64')).toString('utf8');
    const blob = JSON.parse(json) as Partial<EncodedChunkBlob>;
    if (blob.v !== 1 || !Array.isArray(blob.palette) || !Array.isArray(blob.rle) || typeof blob.yMin !== 'number' || typeof blob.yMax !== 'number') return null;
    const height = blob.yMax - blob.yMin + 1;
    if (!Number.isInteger(height) || height < 1 || height > 400) return null;
    const indices = decodeRle(blob.rle, height * 256);
    const updatedAt = typeof payload['updatedAt'] === 'number' && Number.isFinite(payload['updatedAt'])
      ? payload['updatedAt']
      : Date.parse(record.updatedAt) || 0;
    return {
      chunkX: record.cellX,
      chunkZ: record.cellZ,
      yMin: blob.yMin,
      yMax: blob.yMax,
      updatedAt,
      palette: blob.palette,
      indices,
      entities: Array.isArray(blob.entities) ? blob.entities : [],
    };
  } catch {
    return null;
  }
}

function paletteEntryKey(entry: StoredPaletteEntry): string {
  if (entry.stateId !== undefined && Number.isInteger(entry.stateId)) {
    return `${entry.name}#${String(entry.stateId)}`;
  }
  if (entry.props && Object.keys(entry.props).length > 0) {
    const propsStr = Object.entries(entry.props)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join(',');
    return `${entry.name}[${propsStr}]`;
  }
  return entry.name;
}

export class VoxelChunkStore {
  private readonly atlas: Pick<AtlasRepository, 'upsertCells' | 'listCells'> | null;
  private readonly scopeKey: string;
  private readonly clock: ClockPort;
  private readonly logger: LoggerPort | undefined;
  private readonly maxInMemoryChunks: number;

  private readonly cache = new Map<string, DecodedChunkColumn>();
  private readonly lastSavedAt = new Map<string, number>();

  constructor(options: VoxelChunkStoreOptions) {
    this.atlas = options.atlas;
    this.scopeKey = options.scopeKey;
    this.clock = options.clock;
    this.logger = options.logger;
    this.maxInMemoryChunks = Math.max(32, options.maxInMemoryChunks ?? 384);
  }

  private putInCache(chunk: DecodedChunkColumn): void {
    const key = chunkKey(chunk.chunkX, chunk.chunkZ);
    if (this.cache.has(key)) this.cache.delete(key);
    this.cache.set(key, chunk);
    while (this.cache.size > this.maxInMemoryChunks) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  /**
   * Stores freshly captured live chunks in memory and persists them to SQLite
   * (throttled per chunk unless `forcePersist` is true).
   */
  async ingestLiveChunks(
    chunks: readonly LiveChunkCaptureResult[],
    options: { readonly forcePersist?: boolean; readonly minIntervalMs?: number } = {},
  ): Promise<number> {
    if (chunks.length === 0) return 0;
    const now = this.clock.nowMs();
    const nowIso = this.clock.nowIso();
    const minIntervalMs = options.minIntervalMs ?? 20_000;
    const recordsToPersist: AtlasCellRecord[] = [];

    for (const raw of chunks) {
      const col: DecodedChunkColumn = {
        chunkX: raw.chunkX,
        chunkZ: raw.chunkZ,
        yMin: raw.yMin,
        yMax: raw.yMax,
        updatedAt: now,
        palette: raw.palette,
        indices: raw.indices,
        entities: raw.entities,
      };
      this.putInCache(col);
      const key = chunkKey(raw.chunkX, raw.chunkZ);
      const prev = this.lastSavedAt.get(key) ?? 0;
      if (this.atlas !== null && (options.forcePersist === true || now - prev >= minIntervalMs)) {
        recordsToPersist.push({
          scopeKey: this.scopeKey,
          layer: ATLAS_VOXEL_CHUNK_LAYER,
          zoom: 0,
          cellX: raw.chunkX,
          cellY: 0,
          cellZ: raw.chunkZ,
          payload: encodeChunkToPayload(col),
          updatedAt: nowIso,
        });
        this.lastSavedAt.set(key, now);
      }
    }

    if (this.atlas !== null && recordsToPersist.length > 0) {
      try {
        await this.atlas.upsertCells(recordsToPersist);
      } catch (error: unknown) {
        this.logger?.debug('voxel-chunk-store: failed to persist chunks', {
          count: recordsToPersist.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return recordsToPersist.length;
  }

  /**
   * Reads a 3D volume spanning ANY previously visited chunks, merging fresh
   * live chunks (supplied by `captureLiveChunk`) with persisted SQLite chunks.
   */
  async readVolume(
    query: VoxelVolumeQuery,
    options: {
      readonly captureLiveChunk?: (cx: number, cz: number, minY: number, maxY: number) => LiveChunkCaptureResult | null;
      readonly liveEntities?: readonly StoredVoxelEntity[];
      readonly maxVoxels?: number;
    } = {},
  ): Promise<VoxelVolumeResult> {
    const minX = Math.floor(Math.min(query.minX, query.maxX));
    const maxX = Math.floor(Math.max(query.minX, query.maxX));
    const minY = Math.max(-64, Math.floor(Math.min(query.minY, query.maxY)));
    const maxY = Math.min(319, Math.floor(Math.max(query.minY, query.maxY)));
    const minZ = Math.floor(Math.min(query.minZ, query.maxZ));
    const maxZ = Math.floor(Math.max(query.minZ, query.maxZ));
    const maxVoxels = Math.max(10_000, options.maxVoxels ?? 450_000);

    const minCx = Math.floor(minX / 16);
    const maxCx = Math.floor(maxX / 16);
    const minCz = Math.floor(minZ / 16);
    const maxCz = Math.floor(maxZ / 16);

    const resolvedChunks = new Map<string, { readonly col: DecodedChunkColumn; readonly isLive: boolean }>();
    const liveCaptures: LiveChunkCaptureResult[] = [];
    const needFromAtlas: { readonly cx: number; readonly cz: number }[] = [];

    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const key = chunkKey(cx, cz);
        const live = options.captureLiveChunk?.(cx, cz, minY, maxY) ?? null;
        if (live !== null) {
          liveCaptures.push(live);
          const col: DecodedChunkColumn = {
            chunkX: live.chunkX,
            chunkZ: live.chunkZ,
            yMin: live.yMin,
            yMax: live.yMax,
            updatedAt: this.clock.nowMs(),
            palette: live.palette,
            indices: live.indices,
            entities: live.entities,
          };
          resolvedChunks.set(key, { col, isLive: true });
          continue;
        }
        const memHit = this.cache.get(key);
        if (memHit !== undefined) {
          resolvedChunks.set(key, { col: memHit, isLive: false });
          continue;
        }
        needFromAtlas.push({ cx, cz });
      }
    }

    if (liveCaptures.length > 0) {
      void this.ingestLiveChunks(liveCaptures, { minIntervalMs: 10_000 });
    }

    if (needFromAtlas.length > 0 && this.atlas !== null) {
      try {
        const rows = await this.atlas.listCells(this.scopeKey, {
          layer: ATLAS_VOXEL_CHUNK_LAYER,
          zoom: 0,
          bbox: {
            min: { x: minCx, y: 0, z: minCz },
            max: { x: maxCx, y: 0, z: maxCz },
          },
        });
        for (const row of rows) {
          const key = chunkKey(row.cellX, row.cellZ);
          if (resolvedChunks.has(key)) continue;
          const decoded = decodeChunkFromRecord(row);
          if (decoded !== null) {
            this.putInCache(decoded);
            resolvedChunks.set(key, { col: decoded, isLive: false });
          }
        }
      } catch (error: unknown) {
        this.logger?.debug('voxel-chunk-store: atlas read failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    let liveChunks = 0;
    let cachedChunks = 0;
    let missingChunks = 0;
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const item = resolvedChunks.get(chunkKey(cx, cz));
        if (item === undefined) missingChunks += 1;
        else if (item.isLive) liveChunks += 1;
        else cachedChunks += 1;
      }
    }

    const palette: StoredPaletteEntry[] = [];
    const paletteMap = new Map<string, number>();
    const internPalette = (entry: StoredPaletteEntry): number => {
      const k = paletteEntryKey(entry);
      const existing = paletteMap.get(k);
      if (existing !== undefined) return existing;
      const idx = palette.length;
      palette.push(entry);
      paletteMap.set(k, idx);
      return idx;
    };

    const voxels: [number, number, number, number][] = [];
    const entitiesOut: StoredVoxelEntity[] = [];
    const seenEntityKeys = new Set<string>();

    // Add live entities in bounds first (authoritative).
    for (const ent of options.liveEntities ?? []) {
      if (ent.x < minX - 2 || ent.x > maxX + 2 || ent.z < minZ - 2 || ent.z > maxZ + 2) continue;
      if (ent.y < minY - 2 || ent.y > maxY + 4) continue;
      const ek = ent.id !== undefined && ent.id !== null ? `id:${String(ent.id)}` : `pos:${ent.name}:${Math.round(ent.x)},${Math.round(ent.z)}`;
      if (seenEntityKeys.has(ek)) continue;
      seenEntityKeys.add(ek);
      entitiesOut.push({ ...ent, live: true });
    }

    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const entry = resolvedChunks.get(chunkKey(cx, cz));
        if (entry === undefined) continue;
        const { col, isLive } = entry;

        // Collect persisted historical entities for cached chunks.
        if (!isLive) {
          for (const ent of col.entities) {
            if (ent.x < minX - 1 || ent.x > maxX + 1 || ent.z < minZ - 1 || ent.z > maxZ + 1) continue;
            if (ent.y < minY - 2 || ent.y > maxY + 4) continue;
            const ek = ent.id !== undefined && ent.id !== null ? `id:${String(ent.id)}` : `pos:${ent.name}:${Math.round(ent.x)},${Math.round(ent.z)}`;
            if (seenEntityKeys.has(ek)) continue;
            seenEntityKeys.add(ek);
            entitiesOut.push({ ...ent, live: false });
          }
        }

        const localPaletteRemap = new Int32Array(col.palette.length).fill(-1);
        for (let i = 1; i < col.palette.length; i += 1) {
          const pe = col.palette[i];
          if (pe?.name && !isAirBlockName(pe.name)) {
            localPaletteRemap[i] = internPalette(pe);
          }
        }

        const xStart = Math.max(minX, cx * 16);
        const xEnd = Math.min(maxX, cx * 16 + 15);
        const zStart = Math.max(minZ, cz * 16);
        const zEnd = Math.min(maxZ, cz * 16 + 15);
        const yStart = Math.max(minY, col.yMin);
        const yEnd = Math.min(maxY, col.yMax);

        for (let y = yStart; y <= yEnd; y += 1) {
          const yOff = (y - col.yMin) * 256;
          for (let z = zStart; z <= zEnd; z += 1) {
            const zOff = yOff + (z - cz * 16) * 16;
            for (let x = xStart; x <= xEnd; x += 1) {
              const rawIdx = col.indices[zOff + (x - cx * 16)] ?? 0;
              if (rawIdx === 0) continue;
              const mapped = localPaletteRemap[rawIdx] ?? -1;
              if (mapped < 0) continue;
              if (voxels.length >= maxVoxels) break;
              voxels.push([x, y, z, mapped]);
            }
            if (voxels.length >= maxVoxels) break;
          }
          if (voxels.length >= maxVoxels) break;
        }
      }
    }

    const dataSource = liveChunks > 0 && cachedChunks > 0
      ? 'hybrid'
      : liveChunks > 0
        ? 'live'
        : cachedChunks > 0
          ? 'cached'
          : 'empty';

    return {
      bounds: {
        min: { x: minX, y: minY, z: minZ },
        max: { x: maxX, y: maxY, z: maxZ },
      },
      palette,
      voxels,
      entities: entitiesOut,
      liveChunks,
      cachedChunks,
      missingChunks,
      dataSource,
    };
  }

  async listExploredChunks(limit = 500): Promise<ExploredChunkSummary> {
    const map = new Map<string, { readonly chunkX: number; readonly chunkZ: number; readonly updatedAt: string }>();
    for (const col of this.cache.values()) {
      map.set(chunkKey(col.chunkX, col.chunkZ), {
        chunkX: col.chunkX,
        chunkZ: col.chunkZ,
        updatedAt: new Date(col.updatedAt).toISOString(),
      });
    }
    if (this.atlas !== null) {
      try {
        const rows = await this.atlas.listCells(this.scopeKey, {
          layer: ATLAS_VOXEL_CHUNK_LAYER,
          zoom: 0,
          limit: Math.max(limit, 2000),
        });
        for (const row of rows) {
          const key = chunkKey(row.cellX, row.cellZ);
          if (!map.has(key)) {
            map.set(key, { chunkX: row.cellX, chunkZ: row.cellZ, updatedAt: row.updatedAt });
          }
        }
      } catch {
        // Ignore read error
      }
    }
    if (map.size === 0) {
      return {
        totalChunks: 0,
        minChunkX: 0,
        maxChunkX: 0,
        minChunkZ: 0,
        maxChunkZ: 0,
        worldBounds: null,
        chunks: [],
      };
    }
    let minCx = Infinity;
    let maxCx = -Infinity;
    let minCz = Infinity;
    let maxCz = -Infinity;
    const all = [...map.values()];
    for (const c of all) {
      if (c.chunkX < minCx) minCx = c.chunkX;
      if (c.chunkX > maxCx) maxCx = c.chunkX;
      if (c.chunkZ < minCz) minCz = c.chunkZ;
      if (c.chunkZ > maxCz) maxCz = c.chunkZ;
    }
    return {
      totalChunks: all.length,
      minChunkX: minCx,
      maxChunkX: maxCx,
      minChunkZ: minCz,
      maxChunkZ: maxCz,
      worldBounds: {
        min: { x: minCx * 16, y: -64, z: minCz * 16 },
        max: { x: maxCx * 16 + 15, y: 319, z: maxCz * 16 + 15 },
      },
      chunks: all.slice(0, limit),
    };
  }
}
