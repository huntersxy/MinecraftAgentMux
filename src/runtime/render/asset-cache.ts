/**
 * Runtime asset & texture cache backed by `compat-mod`'s `/assets/v1/*` HTTP
 * bridge (with local disk persistence under `run/asset-cache/`).
 *
 * Fetches resolved Minecraft/Mod block models (`elements` + `faces` + rotations),
 * wire `stateId -> { block, properties }` mappings, entity texture mappings,
 * and raw PNG textures on demand in compact gzipped batches, decodes them into
 * RGBA pixel buffers via `png-codec.ts`, and computes accurate average RGB
 * colors (supporting animated vertical strip textures like water/lava/belts by
 * taking the first square tile).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { LoggerPort } from '../../ports/index.ts';
import { decodePngRgba } from './png-codec.ts';

export interface ModelFaceSpec {
  readonly texture: string;
  readonly uv?: readonly [number, number, number, number];
  readonly rotation?: number;
  readonly tintindex?: number;
}

export interface ModelElementRotation {
  readonly origin: readonly [number, number, number];
  readonly axis: 'x' | 'y' | 'z';
  readonly angle: number;
}

export interface ModelElementSpec {
  readonly from: readonly [number, number, number];
  readonly to: readonly [number, number, number];
  readonly rotation?: ModelElementRotation;
  readonly faces: Readonly<Record<string, ModelFaceSpec>>;
}

export interface ModelPartSpec {
  readonly rotX: number;
  readonly rotY: number;
  readonly uvlock?: boolean;
  readonly elements: readonly ModelElementSpec[];
}

export interface ResolvedBlockModel {
  readonly block: string;
  readonly properties?: Readonly<Record<string, string>>;
  readonly faces?: Readonly<Record<string, string>>;
  readonly parts?: readonly ModelPartSpec[];
  readonly isFullCube?: boolean;
}

export interface ResolvedStateInfo {
  readonly block: string;
  readonly properties?: Readonly<Record<string, string>>;
  readonly stateKey: string;
}

export interface DecodedTexture {
  readonly id: string;
  readonly width: number;
  /** Height of one animation frame (equals `width` for vertical strip animations). */
  readonly height: number;
  /** Full decoded PNG height. */
  readonly fullHeight: number;
  readonly rgba: Uint8Array;
  readonly avgColor: { readonly r: number; readonly g: number; readonly b: number; readonly a: number };
  readonly avgHex: string;
  readonly hasTransparency: boolean;
}

export interface AssetCacheOptions {
  /** Resolves the compat-mod HTTP base URL, e.g. `http://host:21170`. */
  readonly resolveBridgeUrl: () => Promise<string | null> | string | null;
  readonly cacheDir?: string;
  readonly logger?: LoggerPort;
}

export interface EnsureAssetsInput {
  readonly blocks?: readonly string[];
  readonly stateIds?: readonly number[];
  readonly entities?: readonly string[];
  readonly textures?: readonly string[];
}

export interface AssetSyncSummary {
  readonly bridgeUrl: string | null;
  readonly assetsHash: string | null;
  readonly vanillaReady: boolean;
  readonly resolvedModels: number;
  readonly resolvedStates: number;
  readonly fetchedTextures: number;
  readonly totalCachedTextures: number;
}

function clampByte(n: number): number {
  return n < 0 ? 0 : n > 255 ? 255 : Math.round(n);
}

function rgbToHex(r: number, g: number, b: number): string {
  const h = (v: number): string => clampByte(v).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

function normalizeTexId(raw: string): string {
  let s = raw.trim().toLowerCase();
  if (s.endsWith('.png')) s = s.slice(0, -4);
  if (s.startsWith('textures/')) s = s.slice(9);
  if (!s.includes(':')) s = `minecraft:${s}`;
  return s;
}

export function normalizeBlockKey(block: string, properties?: Readonly<Record<string, string>>): string {
  let b = block.trim().toLowerCase();
  if (!b.includes(':') && !b.includes('[')) b = `minecraft:${b}`;
  else if (!b.includes(':') && b.includes('[')) b = `minecraft:${b}`;
  if (!properties || Object.keys(properties).length === 0) return b;
  const entries = Object.entries(properties).sort(([a], [c]) => a.localeCompare(c));
  return `${b}[${entries.map(([k, v]) => `${k}=${v}`).join(',')}]`;
}

function decodeTextureBuffer(id: string, pngBytes: Uint8Array): DecodedTexture | null {
  const img = decodePngRgba(pngBytes);
  if (img === null) return null;
  // Minecraft animated textures (water, lava, campfire, belts, portals) are vertical strips (height = k * width).
  const frameHeight = img.height > img.width && img.height % img.width === 0 ? img.width : img.height;
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let aSum = 0;
  let opaqueWeight = 0;
  let hasTransparency = false;
  const pixelCount = img.width * frameHeight;
  for (let i = 0; i < pixelCount; i += 1) {
    const off = i * 4;
    const r = img.data[off] ?? 0;
    const g = img.data[off + 1] ?? 0;
    const b = img.data[off + 2] ?? 0;
    const a = img.data[off + 3] ?? 255;
    if (a < 240) hasTransparency = true;
    aSum += a;
    if (a > 16) {
      const w = a / 255;
      rSum += r * w;
      gSum += g * w;
      bSum += b * w;
      opaqueWeight += w;
    }
  }
  const denom = opaqueWeight > 0 ? opaqueWeight : 1;
  const avgR = clampByte(rSum / denom);
  const avgG = clampByte(gSum / denom);
  const avgB = clampByte(bSum / denom);
  const avgA = clampByte(aSum / Math.max(1, pixelCount));
  return {
    id,
    width: img.width,
    height: frameHeight,
    fullHeight: img.height,
    rgba: img.data,
    avgColor: { r: avgR, g: avgG, b: avgB, a: avgA },
    avgHex: rgbToHex(avgR, avgG, avgB),
    hasTransparency,
  };
}

function safeFileName(key: string): string {
  return key.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Per-session (or process-shared) texture and model cache backed by `compat-mod`.
 */
export class CompatAssetCache {
  private readonly resolveBridgeUrl: () => Promise<string | null> | string | null;
  private readonly cacheDir: string;
  private readonly logger: LoggerPort | undefined;

  private readonly textures = new Map<string, DecodedTexture>();
  private readonly missingTextures = new Set<string>();
  private readonly models = new Map<string, ResolvedBlockModel | null>();
  private readonly states = new Map<number, ResolvedStateInfo | null>();
  private readonly entityTextures = new Map<string, string | null>();
  private readonly blockColorCache = new Map<string, { readonly top: string; readonly side: string }>();

  private bridgeUrl: string | null = null;
  private assetsHash: string | null = null;
  private vanillaReady = false;
  private lastStatusCheckAt = 0;
  private unavailableUntil = 0;

  constructor(options: AssetCacheOptions) {
    this.resolveBridgeUrl = options.resolveBridgeUrl;
    this.cacheDir = path.resolve(options.cacheDir ?? path.join('run', 'asset-cache'));
    this.logger = options.logger;
  }

  getTexture(textureId: string): DecodedTexture | null {
    const key = normalizeTexId(textureId);
    const hit = this.textures.get(key);
    if (hit !== undefined) return hit;
    return this.loadTextureFromDisk(key);
  }

  getModel(blockKey: string): ResolvedBlockModel | null {
    const key = normalizeBlockKey(blockKey);
    const exact = this.models.get(key);
    if (exact !== undefined && exact !== null) return exact;
    const bracketIdx = key.indexOf('[');
    if (bracketIdx > 0) {
      const base = this.models.get(key.slice(0, bracketIdx));
      if (base !== undefined && base !== null) return base;
    }
    return null;
  }

  getStateInfo(stateId: number): ResolvedStateInfo | null {
    return this.states.get(stateId) ?? null;
  }

  getEntityTexture(entityType: string): DecodedTexture | null {
    const key = entityType.trim().toLowerCase();
    const texId = this.entityTextures.get(key);
    if (!texId) return null;
    return this.getTexture(texId);
  }

  /**
   * Returns a cached top/side texture for a block (resolved from compat-mod model).
   */
  getBlockFaceTexture(blockKey: string, face: 'up' | 'down' | 'north' | 'south' | 'east' | 'west' = 'up'): DecodedTexture | null {
    const model = this.getModel(blockKey);
    if (model !== null) {
      const faceTexId = model.faces?.[face]
        ?? (face === 'up' || face === 'down' ? model.faces?.['up'] : model.faces?.['north'])
        ?? model.faces?.['up']
        ?? model.faces?.['north'];
      if (faceTexId) {
        const tex = this.getTexture(faceTexId);
        if (tex !== null) return tex;
      }
      if (model.parts && model.parts.length > 0) {
        for (const part of model.parts) {
          for (const el of part.elements) {
            const f = el.faces[face] ?? Object.values(el.faces)[0];
            if (f?.texture) {
              const tex = this.getTexture(f.texture);
              if (tex !== null) return tex;
            }
          }
        }
      }
    }
    // Direct texture lookup fallback (e.g. `minecraft:block/stone` or `create:block/andesite_casing`)
    const clean = blockKey.split('[')[0]?.trim().toLowerCase() ?? '';
    const full = clean.includes(':') ? clean : `minecraft:${clean}`;
    const [ns, name] = full.split(':');
    if (ns && name) {
      const candidates = face === 'up'
        ? [`${ns}:block/${name}_top`, `${ns}:block/${name}`, `${ns}:block/${name}_side`]
        : [`${ns}:block/${name}_side`, `${ns}:block/${name}`, `${ns}:block/${name}_front`, `${ns}:block/${name}_top`];
      for (const c of candidates) {
        const tex = this.getTexture(c);
        if (tex !== null) return tex;
      }
    }
    return null;
  }

  getBlockAverageColor(blockName: string): { readonly top: string; readonly side: string } | null {
    const key = normalizeBlockKey(blockName);
    const cached = this.blockColorCache.get(key);
    if (cached !== undefined) return cached;
    const topTex = this.getBlockFaceTexture(key, 'up');
    const sideTex = this.getBlockFaceTexture(key, 'north') ?? topTex;
    const topHex = topTex?.avgHex ?? sideTex?.avgHex;
    const sideHex = sideTex?.avgHex ?? topTex?.avgHex;
    if (topHex === undefined || sideHex === undefined) return null;
    const result = { top: topHex, side: sideHex };
    this.blockColorCache.set(key, result);
    return result;
  }

  getStats(): {
    readonly bridgeUrl: string | null;
    readonly assetsHash: string | null;
    readonly vanillaReady: boolean;
    readonly textures: number;
    readonly models: number;
    readonly states: number;
  } {
    return {
      bridgeUrl: this.bridgeUrl,
      assetsHash: this.assetsHash,
      vanillaReady: this.vanillaReady,
      textures: this.textures.size,
      models: this.models.size,
      states: this.states.size,
    };
  }

  private diskDir(): string {
    const bucket = this.assetsHash ?? 'default';
    return path.join(this.cacheDir, safeFileName(bucket));
  }

  private loadTextureFromDisk(textureId: string): DecodedTexture | null {
    if (this.assetsHash === null) return null;
    const filePath = path.join(this.diskDir(), 'textures', `${safeFileName(textureId)}.png`);
    if (!existsSync(filePath)) return null;
    try {
      const buf = readFileSync(filePath);
      const decoded = decodeTextureBuffer(textureId, buf);
      if (decoded !== null) {
        this.textures.set(textureId, decoded);
        return decoded;
      }
    } catch {
      // Ignore corrupt disk cache entry
    }
    return null;
  }

  private saveTextureToDisk(textureId: string, pngBytes: Uint8Array): void {
    if (this.assetsHash === null) return;
    try {
      const dir = path.join(this.diskDir(), 'textures');
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, `${safeFileName(textureId)}.png`), pngBytes);
    } catch {
      // Best-effort disk cache
    }
  }

  private async ensureBridgeStatus(): Promise<string | null> {
    const now = Date.now();
    if (now < this.unavailableUntil) return null;
    if (this.bridgeUrl !== null && now - this.lastStatusCheckAt < 60_000 && this.vanillaReady) {
      return this.bridgeUrl;
    }
    const resolved = await this.resolveBridgeUrl();
    if (!resolved) {
      this.unavailableUntil = now + 15_000;
      return null;
    }
    const base = resolved.replace(/\/+$/, '');
    try {
      const res = await fetch(`${base}/assets/v1/status`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) {
        this.unavailableUntil = now + 30_000;
        return null;
      }
      const data = (await res.json()) as Record<string, unknown>;
      if (data['ok'] !== true) {
        this.unavailableUntil = now + 30_000;
        return null;
      }
      const newHash = typeof data['hash'] === 'string' ? data['hash'] : 'default';
      if (this.assetsHash !== null && this.assetsHash !== newHash) {
        // Server assets updated (e.g. vanilla zip finished downloading): clear negative caches so we fetch newly available textures.
        this.missingTextures.clear();
        this.models.clear();
        this.blockColorCache.clear();
      }
      this.bridgeUrl = base;
      this.assetsHash = newHash;
      this.vanillaReady = data['vanillaReady'] === true;
      this.lastStatusCheckAt = now;
      return base;
    } catch (error: unknown) {
      this.unavailableUntil = now + 15_000;
      this.logger?.debug('asset-cache: compat-mod /assets/v1/status unavailable', {
        url: base,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Batch-fetches any missing block models, stateId properties, entity textures,
   * and PNGs from `compat-mod`'s `/assets/v1/resolve` endpoint.
   */
  async ensureAssets(input: EnsureAssetsInput): Promise<AssetSyncSummary> {
    const base = await this.ensureBridgeStatus();
    if (base === null) {
      return {
        bridgeUrl: null,
        assetsHash: this.assetsHash,
        vanillaReady: this.vanillaReady,
        resolvedModels: 0,
        resolvedStates: 0,
        fetchedTextures: 0,
        totalCachedTextures: this.textures.size,
      };
    }

    const wantBlocks: string[] = [];
    const seenBlocks = new Set<string>();
    for (const raw of input.blocks ?? []) {
      const k = normalizeBlockKey(raw);
      if (seenBlocks.has(k) || this.models.has(k)) continue;
      seenBlocks.add(k);
      wantBlocks.push(k);
    }

    const wantStates: number[] = [];
    const seenStates = new Set<number>();
    for (const sid of input.stateIds ?? []) {
      if (!Number.isInteger(sid) || sid < 0 || seenStates.has(sid) || this.states.has(sid)) continue;
      seenStates.add(sid);
      wantStates.push(sid);
    }

    const wantEntities: string[] = [];
    const seenEntities = new Set<string>();
    for (const raw of input.entities ?? []) {
      const k = raw.trim().toLowerCase();
      if (!k || seenEntities.has(k) || this.entityTextures.has(k)) continue;
      seenEntities.add(k);
      wantEntities.push(k);
    }

    const wantTextures: string[] = [];
    const seenTextures = new Set<string>();
    for (const raw of input.textures ?? []) {
      const k = normalizeTexId(raw);
      if (seenTextures.has(k) || this.textures.has(k) || this.missingTextures.has(k)) continue;
      if (this.loadTextureFromDisk(k) !== null) continue;
      seenTextures.add(k);
      wantTextures.push(k);
    }

    // Also pull textures referenced by already-cached models that aren't decoded yet.
    for (const raw of input.blocks ?? []) {
      const m = this.getModel(raw);
      if (!m) continue;
      for (const texId of Object.values(m.faces ?? {})) {
        const k = normalizeTexId(texId);
        if (!seenTextures.has(k) && !this.textures.has(k) && !this.missingTextures.has(k) && this.loadTextureFromDisk(k) === null) {
          seenTextures.add(k);
          wantTextures.push(k);
        }
      }
      for (const part of m.parts ?? []) {
        for (const el of part.elements) {
          for (const face of Object.values(el.faces)) {
            const k = normalizeTexId(face.texture);
            if (!seenTextures.has(k) && !this.textures.has(k) && !this.missingTextures.has(k) && this.loadTextureFromDisk(k) === null) {
              seenTextures.add(k);
              wantTextures.push(k);
            }
          }
        }
      }
    }

    if (wantBlocks.length === 0 && wantStates.length === 0 && wantEntities.length === 0 && wantTextures.length === 0) {
      return {
        bridgeUrl: base,
        assetsHash: this.assetsHash,
        vanillaReady: this.vanillaReady,
        resolvedModels: 0,
        resolvedStates: 0,
        fetchedTextures: 0,
        totalCachedTextures: this.textures.size,
      };
    }

    let resolvedModels = 0;
    let resolvedStates = 0;
    let fetchedTextures = 0;

    // Chunk requests so we stay well below compat-mod per-request caps.
    const maxBatches = 4;
    let blockOffset = 0;
    let stateOffset = 0;
    let texOffset = 0;
    let entSent = false;

    for (let batch = 0; batch < maxBatches; batch += 1) {
      const bSlice = wantBlocks.slice(blockOffset, blockOffset + 256);
      const sSlice = wantStates.slice(stateOffset, stateOffset + 1024);
      const tSlice = wantTextures.slice(texOffset, texOffset + 160);
      const eSlice = entSent ? [] : wantEntities;
      blockOffset += bSlice.length;
      stateOffset += sSlice.length;
      texOffset += tSlice.length;
      entSent = true;
      if (bSlice.length === 0 && sSlice.length === 0 && tSlice.length === 0 && eSlice.length === 0) break;

      try {
        const res = await fetch(`${base}/assets/v1/resolve`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'accept-encoding': 'gzip',
          },
          body: JSON.stringify({
            blocks: bSlice,
            stateIds: sSlice,
            entities: eSlice,
            textures: tSlice,
            haveTextures: [...this.textures.keys()],
            includePng: true,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) break;
        const payload = (await res.json()) as Record<string, unknown>;
        if (payload['ok'] !== true) break;

        if (typeof payload['hash'] === 'string') this.assetsHash = payload['hash'];
        if (typeof payload['vanillaReady'] === 'boolean') this.vanillaReady = payload['vanillaReady'];

        if (isRecord(payload['states'])) {
          for (const [sidStr, rawInfo] of Object.entries(payload['states'])) {
            const sid = Number(sidStr);
            if (!Number.isInteger(sid) || !isRecord(rawInfo)) continue;
            const block = typeof rawInfo['block'] === 'string' ? rawInfo['block'] : '';
            const stateKey = typeof rawInfo['stateKey'] === 'string' ? rawInfo['stateKey'] : block;
            const properties = isRecord(rawInfo['properties'])
              ? Object.fromEntries(Object.entries(rawInfo['properties']).map(([k, v]) => [k, String(v)]))
              : undefined;
            this.states.set(sid, {
              block,
              stateKey,
              ...(properties !== undefined ? { properties } : {}),
            });
            resolvedStates += 1;
          }
          for (const sid of sSlice) {
            if (!this.states.has(sid)) this.states.set(sid, null);
          }
        }

        if (isRecord(payload['models'])) {
          for (const [mKey, rawModel] of Object.entries(payload['models'])) {
            const parsed = parseResolvedModel(rawModel);
            if (parsed !== null) {
              this.models.set(normalizeBlockKey(mKey), parsed);
              resolvedModels += 1;
            }
          }
          for (const b of bSlice) {
            if (!this.models.has(b)) this.models.set(b, null);
          }
        }

        if (isRecord(payload['entityTextures'])) {
          for (const [entKey, rawTexId] of Object.entries(payload['entityTextures'])) {
            if (typeof rawTexId === 'string' && rawTexId.trim() !== '') {
              this.entityTextures.set(entKey.trim().toLowerCase(), normalizeTexId(rawTexId));
            }
          }
          for (const e of eSlice) {
            if (!this.entityTextures.has(e)) this.entityTextures.set(e, null);
          }
        }

        if (isRecord(payload['textures'])) {
          for (const [tid, b64] of Object.entries(payload['textures'])) {
            if (typeof b64 !== 'string' || b64 === '') continue;
            const key = normalizeTexId(tid);
            const buf = Buffer.from(b64, 'base64');
            const decoded = decodeTextureBuffer(key, buf);
            if (decoded !== null) {
              this.textures.set(key, decoded);
              this.saveTextureToDisk(key, buf);
              fetchedTextures += 1;
            }
          }
        }

        if (Array.isArray(payload['missingTextures'])) {
          for (const mt of payload['missingTextures']) {
            if (typeof mt === 'string' && mt.trim() !== '') {
              this.missingTextures.add(normalizeTexId(mt));
            }
          }
        }
      } catch (error: unknown) {
        this.logger?.debug('asset-cache: /assets/v1/resolve failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        break;
      }
    }

    // Clear block color cache when new textures arrived.
    if (fetchedTextures > 0 || resolvedModels > 0) {
      this.blockColorCache.clear();
    }

    return {
      bridgeUrl: base,
      assetsHash: this.assetsHash,
      vanillaReady: this.vanillaReady,
      resolvedModels,
      resolvedStates,
      fetchedTextures,
      totalCachedTextures: this.textures.size,
    };
  }
}

function parseNumArray(raw: unknown, len: number): number[] | null {
  if (!Array.isArray(raw) || raw.length < len) return null;
  const out: number[] = [];
  for (let i = 0; i < len; i += 1) {
    const n = Number(raw[i]);
    if (!Number.isFinite(n)) return null;
    out.push(n);
  }
  return out;
}

function parseResolvedModel(raw: unknown): ResolvedBlockModel | null {
  if (!isRecord(raw)) return null;
  const block = typeof raw['block'] === 'string' ? raw['block'] : '';
  if (!block) return null;
  const properties = isRecord(raw['properties'])
    ? Object.fromEntries(Object.entries(raw['properties']).map(([k, v]) => [k, String(v)]))
    : undefined;
  const faces = isRecord(raw['faces'])
    ? Object.fromEntries(
      Object.entries(raw['faces'])
        .filter(([, v]) => typeof v === 'string' && v.trim() !== '')
        .map(([k, v]) => [k.toLowerCase(), normalizeTexId(v as string)]),
    )
    : undefined;

  const parts: ModelPartSpec[] = [];
  if (Array.isArray(raw['parts'])) {
    for (const rawPart of raw['parts']) {
      if (!isRecord(rawPart) || !Array.isArray(rawPart['elements'])) continue;
      const elements: ModelElementSpec[] = [];
      for (const rawEl of rawPart['elements']) {
        if (!isRecord(rawEl) || !isRecord(rawEl['faces'])) continue;
        const from = parseNumArray(rawEl['from'], 3);
        const to = parseNumArray(rawEl['to'], 3);
        if (!from || !to) continue;
        const elFaces: Record<string, ModelFaceSpec> = {};
        for (const [dir, rawFace] of Object.entries(rawEl['faces'])) {
          if (!isRecord(rawFace) || typeof rawFace['texture'] !== 'string') continue;
          const uv = parseNumArray(rawFace['uv'], 4);
          const rotation = typeof rawFace['rotation'] === 'number' && Number.isFinite(rawFace['rotation'])
            ? rawFace['rotation']
            : undefined;
          const tintindex = typeof rawFace['tintindex'] === 'number' && Number.isFinite(rawFace['tintindex'])
            ? rawFace['tintindex']
            : undefined;
          const uvTuple = uv?.[0] !== undefined && uv[1] !== undefined && uv[2] !== undefined && uv[3] !== undefined
            ? ([uv[0], uv[1], uv[2], uv[3]] as const)
            : undefined;
          elFaces[dir.toLowerCase()] = {
            texture: normalizeTexId(rawFace['texture']),
            ...(uvTuple !== undefined ? { uv: uvTuple } : {}),
            ...(rotation !== undefined ? { rotation } : {}),
            ...(tintindex !== undefined ? { tintindex } : {}),
          };
        }
        if (Object.keys(elFaces).length === 0) continue;
        let rotation: ModelElementRotation | undefined;
        if (isRecord(rawEl['rotation'])) {
          const origin = parseNumArray(rawEl['rotation']['origin'], 3);
          const axisRaw = rawEl['rotation']['axis'];
          const angle = Number(rawEl['rotation']['angle']);
          if (origin?.[0] !== undefined && origin[1] !== undefined && origin[2] !== undefined && (axisRaw === 'x' || axisRaw === 'y' || axisRaw === 'z') && Number.isFinite(angle)) {
            rotation = { origin: [origin[0], origin[1], origin[2]], axis: axisRaw, angle };
          }
        }
        if (from[0] === undefined || from[1] === undefined || from[2] === undefined || to[0] === undefined || to[1] === undefined || to[2] === undefined) continue;
        elements.push({
          from: [from[0], from[1], from[2]],
          to: [to[0], to[1], to[2]],
          ...(rotation !== undefined ? { rotation } : {}),
          faces: elFaces,
        });
      }
      if (elements.length > 0) {
        parts.push({
          rotX: typeof rawPart['rotX'] === 'number' && Number.isFinite(rawPart['rotX']) ? rawPart['rotX'] : 0,
          rotY: typeof rawPart['rotY'] === 'number' && Number.isFinite(rawPart['rotY']) ? rawPart['rotY'] : 0,
          ...(rawPart['uvlock'] === true ? { uvlock: true } : {}),
          elements,
        });
      }
    }
  }

  return {
    block,
    ...(properties !== undefined ? { properties } : {}),
    ...(faces !== undefined && Object.keys(faces).length > 0 ? { faces } : {}),
    ...(parts.length > 0 ? { parts } : {}),
    ...(typeof raw['isFullCube'] === 'boolean' ? { isFullCube: raw['isFullCube'] } : {}),
  };
}
