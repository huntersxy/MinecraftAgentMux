/**
 * Pure domain primitives for cross-bot incremental knowledge sync:
 *  - portability & server/world scope metadata (`vanilla` | `mod` | `server` | `world`)
 *  - automatic `relatedMods` extraction from `namespace:id` & explicit `mod:<id>` tags
 *  - backward-compatible inference for historical records lacking metadata
 *  - cross-server / cross-modpack applicability evaluation
 *  - deterministic LWW + field/set merge rules (aligned with Java `CompatKnowledgeStore`)
 *  - deletion tombstone precedence, anti-resurrection, and same-key rebuild helpers
 *
 * Pure module: no Node built-ins, no I/O, no explicit `any`.
 */
import type { ExperienceRecord, JsonRecord, MemoryScope, WorldEntryRecord } from './types.ts';
import { normalizeScope } from './scope.ts';

/* -------------------------------------------------------------------------- */
/* Types & Constants                                                          */
/* -------------------------------------------------------------------------- */

export type KnowledgePortability = 'vanilla' | 'mod' | 'server' | 'world';

export type SyncCollection = 'experiences' | 'presets' | 'world_entries' | 'atlas_hotspots';

export const SYNC_COLLECTIONS: readonly SyncCollection[] = Object.freeze([
  'experiences',
  'presets',
  'world_entries',
  'atlas_hotspots',
]);

export const PORTABLE_COLLECTIONS: ReadonlySet<SyncCollection> = new Set<SyncCollection>([
  'experiences',
  'presets',
]);

export const WORLD_LOCAL_COLLECTIONS: ReadonlySet<SyncCollection> = new Set<SyncCollection>([
  'world_entries',
  'atlas_hotspots',
]);

export const EXCLUDED_SYNC_COLLECTIONS: readonly string[] = Object.freeze([
  'atlas_cells',
  'atlas_coverage',
  'episodes',
  'incidents',
  'rag_vectors',
]);

export interface KnowledgeMetaFields {
  portability?: KnowledgePortability;
  relatedMods?: string[];
  explicitPortability?: boolean;
  sourceServer?: string;
  sourceWorldId?: string;
  mcVersion?: string;
  modpackFingerprint?: string;
  revision?: number;
  updatedBy?: string;
  recreatedAfter?: string;
}

export interface NormalizedKnowledgeMeta {
  readonly portability: KnowledgePortability;
  readonly relatedMods: readonly string[];
  readonly explicitPortability: boolean;
  readonly sourceServer?: string;
  readonly sourceWorldId?: string;
  readonly mcVersion?: string;
  readonly modpackFingerprint?: string;
  readonly revision: number;
  readonly updatedBy?: string;
  readonly updatedAt: string;
  readonly recreatedAfter?: string;
  readonly inferred: boolean;
}

export interface TombstoneRecord {
  readonly collection: SyncCollection;
  readonly key: string;
  readonly scopeKey?: string;
  readonly sourceServer?: string;
  readonly sourceWorldId?: string;
  readonly portability?: KnowledgePortability;
  readonly revision: number;
  readonly deletedAt: string;
  readonly deletedBy?: string;
  readonly reason?: string;
  readonly syncSeq?: number;
}

export interface PushedItemWatermark {
  readonly revision: number;
  readonly updatedAt: string;
  readonly tombstone?: boolean;
}

export interface KnowledgeSyncStateRecord {
  readonly serverId: string;
  readonly worldId: string;
  readonly collection: SyncCollection;
  readonly lastPulledSeq: number;
  readonly lastPushedAt?: string;
  readonly serverEpoch?: string;
  readonly compactedBeforeSeq: number;
  readonly compactedBeforeAt?: string;
  readonly modpackFingerprint?: string;
  readonly pushedWatermarks: Readonly<Record<string, PushedItemWatermark>>;
  readonly updatedAt: string;
}

export interface SyncItemEnvelope {
  readonly collection: SyncCollection;
  readonly key: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly updatedBy?: string;
  readonly portability: KnowledgePortability;
  readonly explicitPortability?: boolean;
  readonly relatedMods: readonly string[];
  readonly sourceServer?: string;
  readonly sourceWorldId?: string;
  readonly mcVersion?: string;
  readonly modpackFingerprint?: string;
  readonly recreatedAfter?: string;
  readonly syncSeq?: number;
  readonly data: JsonRecord;
}

export interface KnowledgeSyncRepository {
  getTombstone(collection: SyncCollection, key: string): Promise<TombstoneRecord | null>;
  listTombstones(collection?: SyncCollection): Promise<TombstoneRecord[]>;
  upsertTombstone(record: TombstoneRecord): Promise<void>;
  upsertTombstones(records: readonly TombstoneRecord[]): Promise<void>;
  deleteTombstone(collection: SyncCollection, key: string): Promise<boolean>;
  pruneTombstonesOlderThan(cutoffIso: string): Promise<number>;

  getSyncState(serverId: string, worldId: string, collection: SyncCollection): Promise<KnowledgeSyncStateRecord | null>;
  upsertSyncState(state: KnowledgeSyncStateRecord): Promise<void>;
  listSyncStates(serverId?: string): Promise<KnowledgeSyncStateRecord[]>;
}

export interface ServerModContext {
  readonly serverKey?: string;
  readonly serverId?: string;
  readonly worldId?: string;
  readonly dimension?: string;
  readonly mcVersion?: string;
  readonly modpackFingerprint?: string;
  /** Lowercase mod IDs loaded on the current server; `null` when unknown. */
  readonly loadedMods: ReadonlySet<string> | null;
  /** True only when the server reported a complete loader mod list. */
  readonly modListComplete: boolean;
}

export type ModCompatibilityStatus =
  | 'compatible'
  | 'incompatible_missing_mods'
  | 'isolated_server'
  | 'isolated_world'
  | 'unknown_mods';

export interface ApplicabilityResult {
  readonly applicable: boolean;
  readonly status: ModCompatibilityStatus;
  readonly portability: KnowledgePortability;
  readonly relatedMods: readonly string[];
  readonly missingMods: readonly string[];
  readonly inferred: boolean;
  /** Ranking multiplier: 1.0 full, 0.4 unknown mods, 0.25 partial/missing, 0 isolated. */
  readonly weight: number;
}

/* -------------------------------------------------------------------------- */
/* Mod Extraction & Stopwords                                                 */
/* -------------------------------------------------------------------------- */

const VALID_PORTABILITY: ReadonlySet<string> = new Set(['vanilla', 'mod', 'server', 'world']);
const NON_MOD_NAMESPACES: ReadonlySet<string> = new Set([
  'minecraft',
  'http',
  'https',
  'ws',
  'wss',
  'file',
  'ftp',
  'data',
  'sqlite',
  'postgres',
  'postgresql',
  'mc',
  'action',
  'scope',
  'key',
  'pos',
  'station',
  'base',
  'chest',
  'furnace',
  'hazard',
  'structure',
  'route',
  'survey',
  'zone',
  'exp',
  'mem',
  'risk',
  'item',
  'block',
  'entity',
  'tag',
  'tags',
  'mod',
  'mods',
  'note',
  'tip',
  'error',
  'code',
  'status',
  'tool',
  'tools',
  'strategy',
  'default',
  'local',
  'global',
  'overworld',
  'nether',
  'end',
  'the_nether',
  'the_end',
  'placed',
  'mine',
  'farm',
  'protected',
  'public_building',
  'player_build',
  'experience',
  'world',
  'incident',
  'incidents',
  'preset',
  'presets',
  'forge',
  'neoforge',
  'fabric',
  'c',
  'common',
  'conventional',
  'patchouli',
  'modded',
  'mechanic',
  'resource',
  'ns',
]);

// Strictly lowercase Minecraft ResourceLocation shape; run against original-case text
// so camelCase/UPPERCASE identifiers (e.g. "allowWater:true", "ERROR:code") never match.
// Path must start with [a-z] so host:port ("localhost:25565") and times ("12:30") never match.
const NAMESPACE_ID_RE = /([a-z][a-z0-9_]{1,40}):([a-z][a-z0-9_/.-]{1,64})/g;
const IDENT_CHAR_RE = /[A-Za-z0-9_.-]/;
const JS_LITERAL_PATHS: ReadonlySet<string> = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'nan',
  'infinity',
]);
const EXPLICIT_MOD_TAG_RE = /^mod:([a-z][a-z0-9_.-]{1,64})$/i;
const COORD_MARKER_RE = /(?:@\s*\(?\s*-?\d{1,7}\s*,\s*-?\d{1,4}\s*,\s*-?\d{1,7}\s*\)?|坐标[:：\s]*\(?\s*-?\d{1,7}\s*,\s*-?\d{1,4}\s*,\s*-?\d{1,7}|\(\s*-?\d{2,7}\s*,\s*-?\d{1,4}\s*,\s*-?\d{2,7}\s*\)|本存档|当前存档|world-only|this world)/i;
const SERVER_MARKER_RE = /(?:本服|这服|这个服|当前服|server-only|this server|领地|经济|商店|权限|插件|sethome|spawn|claim|warp|tpa)/i;

export function isSyncableCollection(value: string): value is SyncCollection {
  return value === 'experiences'
    || value === 'presets'
    || value === 'world_entries'
    || value === 'atlas_hotspots';
}

export function isKnowledgePortability(value: unknown): value is KnowledgePortability {
  return typeof value === 'string' && VALID_PORTABILITY.has(value.trim().toLowerCase());
}

export function normalizePortability(value: unknown): KnowledgePortability | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.trim().toLowerCase();
  return VALID_PORTABILITY.has(clean) ? (clean as KnowledgePortability) : undefined;
}

export function normalizeModIdList(raw: unknown): string[] {
  const source: readonly unknown[] = Array.isArray(raw)
    ? raw
    : typeof raw === 'string' && raw.trim() !== ''
      ? raw.split(/[,;\s]+/)
      : [];
  const seen = new Set<string>();
  for (const item of source) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().toLowerCase().replace(/^mod:/, '');
    if (!clean || clean === 'minecraft') continue;
    if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(clean)) continue;
    seen.add(clean);
  }
  return [...seen].sort();
}

export function unionStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] {
  const seen = new Map<string, string>();
  for (const list of [a, b]) {
    if (!list) continue;
    for (const item of list) {
      const clean = item.trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (!seen.has(key)) seen.set(key, clean);
    }
  }
  return [...seen.values()];
}

export function worldLocalSyncKey(dimension: string, rawKey: string): string {
  const dim = dimension.trim().toLowerCase().replace(/^minecraft:/, '') || 'overworld';
  return `${dim}|${rawKey}`;
}

export function parseWorldLocalSyncKey(syncKey: string): { dimension: string; key: string } {
  const sep = syncKey.indexOf('|');
  if (sep <= 0) return { dimension: 'overworld', key: syncKey };
  return {
    dimension: syncKey.slice(0, sep) || 'overworld',
    key: syncKey.slice(sep + 1),
  };
}

/**
 * Pure deterministic 64-bit FNV-1a hex fingerprint for a mod list.
 * Compatible with pure domain modules (no `node:crypto` dependency).
 */
export function computeModpackFingerprint(mods: Iterable<string>): string {
  const sorted = [...new Set([...mods].map((m) => m.trim().toLowerCase()).filter(Boolean))].sort();
  if (sorted.length === 0) return 'vanilla';
  const text = sorted.join('|');
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/**
 * Extract real mod IDs referenced as `namespace:id` tokens.
 *
 * Requires a non-empty `loadedMods` allowlist so arbitrary prose/code tokens
 * (`key:value`, `jump:true`, `mode:plan`, `kind:mine`, `face:up`, error codes,
 * protocol strings, timestamps, etc.) are never misclassified as missing mods.
 * Explicit mod dependencies are still supported via `relatedMods` or `mod:<id>` tags.
 */
export function extractRelatedModsFromText(
  text: string,
  loadedMods?: ReadonlySet<string> | null,
): string[] {
  if (!text || !loadedMods || loadedMods.size === 0) return [];
  const out = new Set<string>();
  NAMESPACE_ID_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NAMESPACE_ID_RE.exec(text)) !== null) {
    const ns = match[1];
    const pathPart = match[2];
    if (!ns || !pathPart) continue;
    const matchStart = match.index;
    const matchEnd = matchStart + match[0].length;
    // Do not match inside a larger camelCase/PascalCase/UPPERCASE/dotted identifier
    // (e.g. "allowWater:true", "obj.mode:plan", "Foo:bar").
    if (matchStart > 0 && IDENT_CHAR_RE.test(text[matchStart - 1] ?? '')) {
      continue;
    }
    const normalizedPath = pathPart.replace(/[.-]+$/, '');
    // Handle chained colon tokens such as "modded:create:crafting/appliances/dough":
    // advance right after the first colon so the inner `namespace:path` is also scanned.
    if (text[matchEnd] === ':' && /[a-z]/.test(text[matchEnd + 1] ?? '')) {
      NAMESPACE_ID_RE.lastIndex = matchStart + ns.length + 1;
      if (!NON_MOD_NAMESPACES.has(ns) && !JS_LITERAL_PATHS.has(normalizedPath) && loadedMods.has(ns)) {
        out.add(ns);
      }
      continue;
    }
    // Ignore trailing uppercase characters indicating camelCase/mixed-case values
    // (e.g. "key:myValue" where the regex stopped before "V").
    if (/[A-Z]/.test(text[matchEnd] ?? '')) {
      continue;
    }
    if (NON_MOD_NAMESPACES.has(ns)) continue;
    if (JS_LITERAL_PATHS.has(normalizedPath)) continue;
    if (loadedMods.has(ns)) {
      out.add(ns);
    }
  }
  return [...out].sort();
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 5 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (value.trim() !== '') out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const val of Object.values(value as Record<string, unknown>)) {
      collectStrings(val, out, depth + 1);
    }
  }
}

export function extractRelatedModsFromValues(
  values: readonly unknown[],
  tags?: readonly string[],
  loadedMods?: ReadonlySet<string> | null,
): string[] {
  const out = new Set<string>();
  if (tags) {
    for (const tag of tags) {
      const m = EXPLICIT_MOD_TAG_RE.exec(tag.trim());
      if (m?.[1]) {
        const modId = m[1].toLowerCase();
        if (modId !== 'minecraft') out.add(modId);
      }
    }
  }
  const strings: string[] = [];
  for (const v of values) collectStrings(v, strings);
  const extracted = extractRelatedModsFromText(strings.join('\n'), loadedMods);
  for (const modId of extracted) out.add(modId);
  return [...out].sort();
}

/* -------------------------------------------------------------------------- */
/* Revision & Timestamp Ordering                                              */
/* -------------------------------------------------------------------------- */

export function parseIsoMs(iso: string | undefined | null): number {
  if (typeof iso !== 'string' || iso.trim() === '') return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function minIso(a: string | undefined, b: string | undefined): string {
  const ma = parseIsoMs(a);
  const mb = parseIsoMs(b);
  if (ma <= 0) return b ?? '';
  if (mb <= 0) return a ?? '';
  return ma <= mb ? (a ?? '') : (b ?? '');
}

export function maxIso(a: string | undefined, b: string | undefined): string {
  const ma = parseIsoMs(a);
  const mb = parseIsoMs(b);
  if (ma <= 0) return b ?? '';
  if (mb <= 0) return a ?? '';
  return ma >= mb ? (a ?? '') : (b ?? '');
}

export function nextRevision(currentRev: number | undefined, tombstoneRev?: number): number {
  const c = typeof currentRev === 'number' && Number.isFinite(currentRev) && currentRev > 0
    ? Math.trunc(currentRev)
    : 0;
  const t = typeof tombstoneRev === 'number' && Number.isFinite(tombstoneRev) && tombstoneRev > 0
    ? Math.trunc(tombstoneRev)
    : 0;
  return Math.max(c, t) + 1;
}

/**
 * Returns an ISO timestamp strictly greater than any previous ISO timestamp
 * provided, preventing equal-ms ties during rapid delete/rebuild cycles.
 */
export function nextTimestampIso(nowMs: number, ...previousIsos: (string | undefined | null)[]): string {
  let maxMs = nowMs;
  for (const iso of previousIsos) {
    const ms = parseIsoMs(iso);
    if (ms >= maxMs) maxMs = ms + 1;
  }
  return new Date(maxMs).toISOString();
}

export interface VersionLike {
  readonly revision?: number;
  readonly updatedAt?: string;
  readonly updatedBy?: string;
}

/** Deterministic total order: (revision, updatedAtMs, updatedBy). */
export function compareVersions(a: VersionLike, b: VersionLike): number {
  const revA = Math.max(1, Math.trunc(a.revision ?? 1));
  const revB = Math.max(1, Math.trunc(b.revision ?? 1));
  if (revA !== revB) return revA < revB ? -1 : 1;
  const msA = parseIsoMs(a.updatedAt);
  const msB = parseIsoMs(b.updatedAt);
  if (msA !== msB) return msA < msB ? -1 : 1;
  const byA = a.updatedBy ?? '';
  const byB = b.updatedBy ?? '';
  if (byA !== byB) return byA < byB ? -1 : 1;
  return 0;
}

export function compareTombstones(a: TombstoneRecord, b: TombstoneRecord): number {
  const revA = Math.max(1, Math.trunc(a.revision));
  const revB = Math.max(1, Math.trunc(b.revision));
  if (revA !== revB) return revA < revB ? -1 : 1;
  const msA = parseIsoMs(a.deletedAt);
  const msB = parseIsoMs(b.deletedAt);
  if (msA !== msB) return msA < msB ? -1 : 1;
  const byA = a.deletedBy ?? '';
  const byB = b.deletedBy ?? '';
  if (byA !== byB) return byA < byB ? -1 : 1;
  return 0;
}

/**
 * True when a tombstone defeats a live record (aligned with Java `CompatKnowledgeStore.tombstoneWins`).
 * Delete-wins bias on exact (revision, timestamp) tie prevents resurrection during concurrent edit+delete.
 */
export function tombstoneWins(live: VersionLike, tomb: TombstoneRecord): boolean {
  const liveRev = Math.max(1, Math.trunc(live.revision ?? 1));
  const tombRev = Math.max(1, Math.trunc(tomb.revision));
  if (tombRev > liveRev) return true;
  if (liveRev > tombRev) return false;
  return parseIsoMs(tomb.deletedAt) >= parseIsoMs(live.updatedAt);
}

/* -------------------------------------------------------------------------- */
/* Metadata Inference (with backward compatibility for historical records)    */
/* -------------------------------------------------------------------------- */

function readOptionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

export function inferExperienceMeta(
  entry: ExperienceRecord,
  context?: Partial<ServerModContext> | null,
): NormalizedKnowledgeMeta {
  const explicit = entry.explicitPortability === true;
  const storedPort = normalizePortability(entry.portability);
  const storedMods = normalizeModIdList(entry.relatedMods);
  const extractedMods = extractRelatedModsFromValues(
    [entry.task, entry.summary, entry.lessons, entry.tools],
    entry.tags,
    context?.loadedMods,
  );
  const relatedMods = normalizeModIdList([...storedMods, ...extractedMods]);
  const combinedText = [
    entry.task ?? '',
    entry.summary ?? '',
    ...(entry.lessons ?? []),
    ...(entry.tags ?? []),
  ].join(' ');
  const scope = normalizeScope(entry.scope);

  let portability: KnowledgePortability;
  let inferred = false;
  if (storedPort !== undefined && explicit) {
    portability = storedPort;
  } else if (storedPort !== undefined) {
    portability = storedPort === 'vanilla' && relatedMods.length > 0 ? 'mod' : storedPort;
    inferred = storedPort === 'vanilla' && relatedMods.length > 0;
  } else {
    inferred = true;
    if (relatedMods.length > 0) {
      portability = 'mod';
    } else if (scope.serverKey === 'global') {
      portability = 'vanilla';
    } else if (COORD_MARKER_RE.test(combinedText)) {
      portability = 'world';
    } else if (SERVER_MARKER_RE.test(combinedText)) {
      portability = 'server';
    } else {
      portability = 'server';
    }
  }

  const revision = Math.max(1, Math.trunc(Number(entry.revision) || 1));
  const sourceServer = readOptionalText(entry.sourceServer)
    ?? (scope.serverKey !== 'global' ? scope.serverKey : undefined);
  const sourceWorldId = readOptionalText(entry.sourceWorldId) ?? scope.worldId;
  const mcVersion = readOptionalText(entry.mcVersion);
  const modpackFingerprint = readOptionalText(entry.modpackFingerprint);
  const updatedBy = readOptionalText(entry.updatedBy);
  const recreatedAfter = readOptionalText(entry.recreatedAfter);

  return {
    portability,
    relatedMods,
    explicitPortability: explicit,
    ...(sourceServer !== undefined ? { sourceServer } : {}),
    ...(sourceWorldId !== undefined ? { sourceWorldId } : {}),
    ...(mcVersion !== undefined ? { mcVersion } : {}),
    ...(modpackFingerprint !== undefined ? { modpackFingerprint } : {}),
    revision,
    ...(updatedBy !== undefined ? { updatedBy } : {}),
    updatedAt: entry.updatedAt ?? entry.createdAt ?? '',
    ...(recreatedAfter !== undefined ? { recreatedAfter } : {}),
    inferred,
  };
}

export function inferWorldEntryMeta(
  entry: WorldEntryRecord,
  context?: Partial<ServerModContext> | null,
): NormalizedKnowledgeMeta {
  const scope = normalizeScope(entry.scope);
  const storedMods = normalizeModIdList(entry.relatedMods);
  const extractedMods = extractRelatedModsFromValues(
    [entry.key, entry.note, entry.value],
    undefined,
    context?.loadedMods,
  );
  const relatedMods = normalizeModIdList([...storedMods, ...extractedMods]);
  const explicit = entry.explicitPortability === true;
  const storedPort = normalizePortability(entry.portability);

  // Coordinates, stations, structures, routes, hazards, and survey sectors are ALWAYS world-bound.
  const isGlobalTip = scope.serverKey === 'global'
    && (entry.category === 'tip' || entry.category === 'general')
    && !entry.pos;
  let portability: KnowledgePortability;
  if (explicit && storedPort !== undefined && isGlobalTip) {
    portability = storedPort;
  } else if (isGlobalTip) {
    portability = relatedMods.length > 0 ? 'mod' : 'vanilla';
  } else {
    portability = 'world';
  }

  const revision = Math.max(1, Math.trunc(Number(entry.revision) || 1));
  const sourceServer = readOptionalText(entry.sourceServer)
    ?? (scope.serverKey !== 'global' ? scope.serverKey : undefined);
  const sourceWorldId = readOptionalText(entry.sourceWorldId) ?? scope.worldId;
  const mcVersion = readOptionalText(entry.mcVersion);
  const modpackFingerprint = readOptionalText(entry.modpackFingerprint);
  const updatedBy = readOptionalText(entry.updatedBy);
  const recreatedAfter = readOptionalText(entry.recreatedAfter);

  return {
    portability,
    relatedMods,
    explicitPortability: explicit,
    ...(sourceServer !== undefined ? { sourceServer } : {}),
    ...(sourceWorldId !== undefined ? { sourceWorldId } : {}),
    ...(mcVersion !== undefined ? { mcVersion } : {}),
    ...(modpackFingerprint !== undefined ? { modpackFingerprint } : {}),
    revision,
    ...(updatedBy !== undefined ? { updatedBy } : {}),
    updatedAt: entry.updatedAt || entry.createdAt || '',
    ...(recreatedAfter !== undefined ? { recreatedAfter } : {}),
    inferred: storedPort === undefined,
  };
}

/* -------------------------------------------------------------------------- */
/* Cross-Server / Cross-Modpack Applicability                                 */
/* -------------------------------------------------------------------------- */

function matchesServerIdentity(
  meta: Pick<NormalizedKnowledgeMeta, 'sourceServer'>,
  entryScope: MemoryScope,
  ctx: ServerModContext,
): boolean {
  if (entryScope.serverKey === 'global') return true;
  if (ctx.serverId && meta.sourceServer === ctx.serverId) return true;
  if (ctx.serverKey !== undefined && ctx.serverKey !== '') {
    const keyLower = ctx.serverKey.toLowerCase();
    if (meta.sourceServer?.toLowerCase() === keyLower) return true;
    if (entryScope.serverKey.toLowerCase() === keyLower) return true;
  }
  return false;
}

function matchesWorldIdentity(
  meta: Pick<NormalizedKnowledgeMeta, 'sourceServer' | 'sourceWorldId'>,
  entryScope: MemoryScope,
  ctx: ServerModContext,
): boolean {
  if (!matchesServerIdentity(meta, entryScope, ctx)) return false;
  const docWorld = meta.sourceWorldId ?? entryScope.worldId;
  const curWorld = ctx.worldId;
  if (docWorld && curWorld) return docWorld === curWorld;
  // When neither or only one side has verified worldId, require exact server match.
  return true;
}

export function evaluateApplicability(
  meta: NormalizedKnowledgeMeta,
  rawEntryScope: Partial<MemoryScope> | null | undefined,
  context: ServerModContext,
): ApplicabilityResult {
  const entryScope = normalizeScope(rawEntryScope);
  const { portability, relatedMods, inferred } = meta;

  if (portability === 'world') {
    const ok = matchesWorldIdentity(meta, entryScope, context);
    return {
      applicable: ok,
      status: ok ? 'compatible' : 'isolated_world',
      portability,
      relatedMods,
      missingMods: [],
      inferred,
      weight: ok ? 1 : 0,
    };
  }

  if (portability === 'server') {
    const ok = matchesServerIdentity(meta, entryScope, context);
    return {
      applicable: ok,
      status: ok ? 'compatible' : 'isolated_server',
      portability,
      relatedMods,
      missingMods: [],
      inferred,
      weight: ok ? 1 : 0,
    };
  }

  if (portability === 'mod') {
    if (relatedMods.length === 0) {
      return {
        applicable: true,
        status: 'compatible',
        portability,
        relatedMods,
        missingMods: [],
        inferred,
        weight: 1,
      };
    }
    if (context.loadedMods === null) {
      // Unknown mod list: allow read with lower weight, caller blocks blind cross-server upload.
      return {
        applicable: true,
        status: 'unknown_mods',
        portability,
        relatedMods,
        missingMods: [],
        inferred,
        weight: 0.4,
      };
    }
    const missingMods = relatedMods.filter((modId) => !context.loadedMods?.has(modId));
    if (missingMods.length === 0) {
      return {
        applicable: true,
        status: 'compatible',
        portability,
        relatedMods,
        missingMods: [],
        inferred,
        weight: 1,
      };
    }
    return {
      applicable: false,
      status: 'incompatible_missing_mods',
      portability,
      relatedMods,
      missingMods,
      inferred,
      weight: context.modListComplete ? 0 : 0.25,
    };
  }

  // vanilla: always reusable across servers/modpacks
  return {
    applicable: true,
    status: 'compatible',
    portability: 'vanilla',
    relatedMods,
    missingMods: [],
    inferred,
    weight: 1,
  };
}

/* -------------------------------------------------------------------------- */
/* Deterministic Merges (aligned with Java `CompatKnowledgeStore`)            */
/* -------------------------------------------------------------------------- */

export function mergeExperienceRecords(
  existing: ExperienceRecord,
  incoming: ExperienceRecord,
): ExperienceRecord {
  const cmp = compareVersions(
    { revision: Number(incoming.revision) || 1, updatedAt: incoming.updatedAt ?? '', updatedBy: incoming.updatedBy ?? '' },
    { revision: Number(existing.revision) || 1, updatedAt: existing.updatedAt ?? '', updatedBy: existing.updatedBy ?? '' },
  );
  const winner = cmp >= 0 ? incoming : existing;
  const loser = cmp >= 0 ? existing : incoming;
  const maxRev = Math.max(
    Math.max(1, Math.trunc(Number(existing.revision) || 1)),
    Math.max(1, Math.trunc(Number(incoming.revision) || 1)),
  );
  const relatedMods = normalizeModIdList([
    ...(Array.isArray(winner.relatedMods) ? winner.relatedMods : []),
    ...(Array.isArray(loser.relatedMods) ? loser.relatedMods : []),
  ]);
  const explicitPort = winner.explicitPortability === true;
  let portability = normalizePortability(winner.portability) ?? 'server';
  if (!explicitPort && portability === 'vanilla' && relatedMods.length > 0) {
    portability = 'mod';
  }
  const summary = (winner.summary ?? '').trim() !== '' ? winner.summary : loser.summary;
  const task = (winner.task ?? '').trim() !== '' ? winner.task : loser.task;
  const createdAt = minIso(existing.createdAt, incoming.createdAt);
  const updatedAt = maxIso(existing.updatedAt, incoming.updatedAt);
  const recreatedAfter = maxIso(existing.recreatedAfter, incoming.recreatedAfter);

  const merged: ExperienceRecord = {
    ...loser,
    ...winner,
    id: existing.id,
    scope: normalizeScope(winner.scope),
    ...(task !== undefined ? { task } : {}),
    ...(summary !== undefined ? { summary } : {}),
    lessons: unionStringList(winner.lessons, loser.lessons),
    tags: unionStringList(winner.tags, loser.tags),
    tools: unionStringList(winner.tools, loser.tools),
    relatedMods,
    portability,
    revision: maxRev,
    attempts: Math.max(Number(existing.attempts) || 1, Number(incoming.attempts) || 1),
    reuseCount: Math.max(Number(existing.reuseCount) || 0, Number(incoming.reuseCount) || 0),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(recreatedAfter ? { recreatedAfter } : {}),
  };
  // Never keep stale float embeddings from remote or merged text changes.
  const sameText = (existing.task ?? '') === (merged.task ?? '')
    && (existing.summary ?? '') === (merged.summary ?? '')
    && (existing.lessons ?? []).join('\0') === (merged.lessons ?? []).join('\0');
  if (sameText && Array.isArray(existing.embedding) && existing.embedding.length > 0) {
    merged.embedding = existing.embedding;
    if (existing.embeddingModel !== undefined) merged.embeddingModel = existing.embeddingModel;
  } else {
    delete merged.embedding;
    delete merged.embeddingModel;
  }
  return merged;
}

export function mergeWorldEntryRecords(
  existing: WorldEntryRecord,
  incoming: WorldEntryRecord,
): WorldEntryRecord {
  const cmp = compareVersions(
    {
      revision: Number(incoming.revision) || 1,
      updatedAt: incoming.updatedAt,
      updatedBy: typeof incoming.updatedBy === 'string' ? incoming.updatedBy : '',
    },
    {
      revision: Number(existing.revision) || 1,
      updatedAt: existing.updatedAt,
      updatedBy: typeof existing.updatedBy === 'string' ? existing.updatedBy : '',
    },
  );
  const winner = cmp >= 0 ? incoming : existing;
  const loser = cmp >= 0 ? existing : incoming;
  const maxRev = Math.max(
    Math.max(1, Math.trunc(Number(existing.revision) || 1)),
    Math.max(1, Math.trunc(Number(incoming.revision) || 1)),
  );
  const relatedMods = normalizeModIdList([
    ...(Array.isArray(winner.relatedMods) ? winner.relatedMods : []),
    ...(Array.isArray(loser.relatedMods) ? loser.relatedMods : []),
  ]);
  const createdAt = minIso(existing.createdAt, incoming.createdAt) || winner.createdAt;
  const updatedAt = maxIso(existing.updatedAt, incoming.updatedAt) || winner.updatedAt;
  const recreatedAfter = maxIso(
    typeof existing.recreatedAfter === 'string' ? existing.recreatedAfter : undefined,
    typeof incoming.recreatedAfter === 'string' ? incoming.recreatedAfter : undefined,
  );
  return {
    ...loser,
    ...winner,
    key: existing.key,
    scope: normalizeScope(winner.scope),
    relatedMods,
    revision: maxRev,
    createdAt,
    updatedAt,
    ...(recreatedAfter ? { recreatedAfter } : {}),
  };
}
