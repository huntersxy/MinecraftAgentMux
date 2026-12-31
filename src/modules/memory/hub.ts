/**
 * Unified MemoryHub — Single RAG-Enhanced Memory Module.
 *
 * Unifies all four persistent memory stores under one roof:
 *   1. `world`      (WorldMemory: scoped facts, stations, protected structures, routes)
 *   2. `experience` (ExperienceMemory: distilled Worker task lessons & pitfalls)
 *   3. `incidents`  (IncidentMemory: deaths, damage events, hazard candidates & risks)
 *   4. `chests`     (ChestMemory: inspected container inventories & coordinates)
 *
 * Every store is projected into normalized documents indexed by `RagEngine`
 * (BM25 + CJK bigrams + optional remote embeddings + RRF + spatial/recency boosts)
 * so a single `search` or `context_pack` call retrieves cross-domain knowledge.
 *
 * Persistence is fully asynchronous through the injected `MemoryRepository`;
 * `createMemoryHub()` is the async composition factory (it awaits `rag.init()`).
 */
import type { LoggerPort } from '../../ports/platform.ts';
import { ChestMemory, posKey } from './chest-memory.ts';
import {
  asArray,
  defaultDamageClassifier,
  isRecord,
  pickNullableText,
  pickText,
  pickValue,
  toFiniteNumber,
  toText,
  toVec3,
  truthyText,
  type DamageClassifierPort,
  type MemoryDeps,
  type MemoryPlatformPorts,
  type ModHintsPort,
} from './deps.ts';
import type { EmbeddingOptions } from './embedding-config.ts';
import { EpisodeMemory } from './episodes.ts';
import {
  ExperienceMemory,
  type ExperienceSummary,
} from './experience-memory.ts';
import { IncidentMemory } from './incident-memory.ts';
import { TaskLearning } from './learning.ts';
import {
  createHashText,
  RagEngine,
  type HashTextFn,
  type MemoryDocument,
  type RagHit,
  type RagStatsResult,
} from './rag-engine.ts';
import {
  evaluateApplicability,
  inferExperienceMeta,
  type KnowledgeSyncRepository,
  type ServerModContext,
} from './knowledge-scope.ts';
import type { MemoryRepository } from './repository.ts';
import { matchesScopeFamily, normalizeScope, sameScope, scopeKey, type MemoryScopeMatchMode } from './scope.ts';
import type { JsonRecord, MemoryScope, Vec3 } from './types.ts';
import { WorldMemory, type WorldSummary } from './world-memory.ts';

export const MEMORY_DOMAINS: readonly MemoryDomain[] = Object.freeze(['world', 'experience', 'incidents', 'chests']);

export type MemoryDomain = 'world' | 'experience' | 'incidents' | 'chests';

export interface MemoryHubOptions {
  repository: MemoryRepository;
  platform: MemoryPlatformPorts;
  logger?: LoggerPort;
  embedding?: EmbeddingOptions;
  maxEntries?: number;
  maxExperiences?: number;
  maxEpisodes?: number;
  maxVectors?: number;
  syncRepository?: KnowledgeSyncRepository;
  getModContext?: () => Partial<ServerModContext>;
  damage?: DamageClassifierPort;
  mods?: ModHintsPort;
  currentScope?: () => Partial<MemoryScope> | null;
  incidentLimit?: number;
  hazardLimit?: number;
  candidateLimit?: number;
  world?: WorldMemory;
  episodes?: EpisodeMemory;
  experience?: ExperienceMemory;
  learning?: TaskLearning;
  incidents?: IncidentMemory;
  chests?: ChestMemory;
  rag?: RagEngine;
}

export interface MemoryHubServices {
  repository: MemoryRepository;
  world: WorldMemory;
  episodes: EpisodeMemory;
  experience: ExperienceMemory;
  learning: TaskLearning;
  incidents: IncidentMemory;
  chests: ChestMemory;
  rag: RagEngine;
  readonly hash: HashTextFn;
  readonly mods?: ModHintsPort;
  readonly getModContext?: () => Partial<ServerModContext>;
}

export interface HubSearchOptions {
  query?: unknown;
  scope?: Partial<MemoryScope> | null;
  domains?: unknown;
  allScopes?: boolean;
  position?: unknown;
  limit?: number | undefined;
  minScore?: number | undefined;
  useRemote?: boolean | undefined;
  scopeMode?: MemoryScopeMatchMode;
  modContext?: Partial<ServerModContext> | null;
  includeIncompatible?: boolean;
}

export interface HubSearchResult extends JsonRecord {
  ok: true;
  action: 'search';
  mode: string;
  query: string;
  domains: MemoryDomain[];
  totalCandidates: number;
  count: number;
  hits: RagHit[];
  contextBlock: string;
}

export interface ContextPackOptions {
  query?: unknown;
  domains?: unknown;
  useRemote?: boolean | undefined;
  scope?: Partial<MemoryScope> | null;
  position?: unknown;
  limit?: number | undefined;
  allScopes?: boolean;
  scopeMode?: MemoryScopeMatchMode;
}

export interface ContextPackResult extends JsonRecord {
  ok: true;
  action: 'context_pack';
  modHints?: string;
  mode: string;
  query: string;
  count: number;
  grouped: Record<MemoryDomain, RagHit[]>;
  hits: RagHit[];
  contextBlock: string;
}

export interface DirectiveHintsOptions {
  scope?: Partial<MemoryScope> | null;
  query?: unknown;
  position?: unknown;
}

export interface DirectiveHintsResult extends JsonRecord {
  experiences: JsonRecord[];
  context: string;
}

export interface ReindexOptions {
  domains?: unknown;
  scope?: Partial<MemoryScope> | null;
}

export interface ReindexResult extends JsonRecord {
  ok: true;
  action: 'reindex';
  domains: MemoryDomain[];
  indexed: number;
  pending?: number;
  total: number;
  mode: string;
  rag: RagStatsResult;
}

export interface HubStatsOptions {
  scope?: Partial<MemoryScope> | null;
}

export interface HubStatsResult extends JsonRecord {
  ok: true;
  action: 'stats';
  scope: Partial<MemoryScope> | null;
  episodes: { entries: number; limit: number };
  domains: {
    world: WorldSummary;
    experience: ExperienceSummary;
    incidents: { incidents: number; hazards: number; candidates: number };
    chests: { containers: number; source: 'sqlite' };
  };
  rag: RagStatsResult;
}

export type MemoryHintAudience = 'chat' | 'worker' | 'reflex' | 'plugin';

/** Structured memory hint shared with context/adapters without coupling to audit strings. */
export interface MemoryHint {
  readonly id: string;
  readonly domain: MemoryDomain;
  readonly docId: string;
  readonly summary: string;
  readonly score: number;
  readonly lexicalScore: number;
  readonly vectorScore: number;
  readonly scope: MemoryScope;
  readonly pos: Vec3 | null;
  readonly distance: number | null;
  readonly updatedAt: string | null;
  readonly data: unknown;
}

export interface ContextHintsOptions {
  query?: unknown;
  scope?: Partial<MemoryScope> | null;
  domains?: unknown;
  allScopes?: boolean;
  position?: unknown;
  limit?: number | undefined;
  minScore?: number | undefined;
  useRemote?: boolean | undefined;
  audience?: MemoryHintAudience | null;
}

export interface ContextHintsResult extends JsonRecord {
  ok: true;
  action: 'context_hints';
  mode: string;
  query: string;
  audience: MemoryHintAudience | null;
  count: number;
  hints: MemoryHint[];
  contextBlock: string;
}

export interface ContextHitLike {
  summary?: unknown;
  distance?: unknown;
  score?: unknown;
}

export interface CollectDocumentsOptions {
  domains?: unknown;
  scope?: Partial<MemoryScope> | null;
}

export interface CollectedDocuments {
  domains: MemoryDomain[];
  docs: MemoryDocument[];
}

function isDomain(value: string): value is MemoryDomain {
  return value === 'world' || value === 'experience' || value === 'incidents' || value === 'chests';
}

const HINT_AUDIENCE_DEFAULT_LIMITS: Readonly<Record<MemoryHintAudience, number>> = {
  chat: 4,
  worker: 10,
  reflex: 4,
  plugin: 16,
};

function parseHintAudience(value: unknown): MemoryHintAudience | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return normalized === 'chat' || normalized === 'worker' || normalized === 'reflex' || normalized === 'plugin'
    ? normalized
    : null;
}

function normalizeDomains(domains: unknown): MemoryDomain[] {
  if (!domains) return [...MEMORY_DOMAINS];
  const raw = Array.isArray(domains) ? asArray(domains)
    : typeof domains === 'string' ? domains.split(',') : [];
  const out: MemoryDomain[] = [];
  for (const item of raw) {
    const value = (typeof item === 'string' ? item : toText(item)).trim().toLowerCase();
    if (isDomain(value) && !out.includes(value)) out.push(value);
  }
  return out.length ? out : [...MEMORY_DOMAINS];
}

function posLabel(pos: unknown): string {
  if (!isRecord(pos)) return '';
  const x = Number(pos['x']);
  const z = Number(pos['z']);
  if (!Number.isFinite(x) || !Number.isFinite(z)) return '';
  const rawY = Number(pos['y']);
  const y = Number.isFinite(rawY) ? String(Math.round(rawY)) : '?';
  return `@(${String(Math.round(x))},${y},${String(Math.round(z))})`;
}

function numericOption(value: unknown, fallback: number): number {
  const parsed = toFiniteNumber(value);
  return parsed ?? fallback;
}

async function finishWithin<T>(operation: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        resolve(null);
      }, ms);
    });
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class MemoryHub {
  readonly world: WorldMemory;
  readonly episodes: EpisodeMemory;
  readonly experience: ExperienceMemory;
  readonly learning: TaskLearning;
  readonly incidents: IncidentMemory;
  readonly chests: ChestMemory;
  readonly rag: RagEngine;

  private readonly repository: MemoryRepository;
  private readonly hash: HashTextFn;
  private readonly mods: ModHintsPort | null;
  private readonly getModContext: (() => Partial<ServerModContext>) | null;

  constructor(services: MemoryHubServices) {
    this.repository = services.repository;
    this.world = services.world;
    this.episodes = services.episodes;
    this.experience = services.experience;
    this.learning = services.learning;
    this.incidents = services.incidents;
    this.chests = services.chests;
    this.rag = services.rag;
    this.hash = services.hash;
    this.mods = services.mods ?? null;
    this.getModContext = services.getModContext ?? null;
  }

  async _collectWorldDocs(scope: Partial<MemoryScope> | null = null): Promise<MemoryDocument[]> {
    const docs: MemoryDocument[] = [];
    await this.world.pruneExpired();
    const entries = await this.repository.listWorldEntries(scope ? scopeKey(scope) : null);
    for (const entry of entries) {
      const scope = normalizeScope(entry.scope);
      const valueObj = isRecord(entry.value) ? entry.value : null;
      const valText = entry.value !== null && typeof entry.value === 'object'
        ? toText(entry.value).slice(0, 600)
        : toText(entry.value);
      const pos = entry.pos ?? toVec3(valueObj?.['origin']) ?? toVec3(valueObj?.['pos'])
        ?? toVec3(valueObj?.['center']);
      const text = [entry.key, entry.category, entry.note, valText].filter(Boolean).join(' ');
      // Explicit aliases are local lexical evidence only. No translation,
      // namespace guessing or mutation of persisted memory/embedding text.
      const aliasValues: unknown = valueObj?.['aliases'];
      const aliasList: unknown[] = Array.isArray(aliasValues) ? aliasValues.slice(0, 8) : [];
      const aliases = [
        valueObj?.['name'], valueObj?.['alias'],
        ...aliasList,
      ].filter((value): value is string => typeof value === 'string' && value.trim() !== '')
        .map((value) => value.trim().slice(0, 128));
      const lexicalTitle = [entry.key, entry.category, ...aliases].filter(Boolean).join(' ');
      const summary = `[world/${entry.category || 'general'}] ${entry.key}${posLabel(pos)}${entry.note ? `: ${entry.note}` : ''}`;
      docs.push({
        docId: `world:${scopeKey(scope)}:${entry.key}`,
        domain: 'world',
        id: entry.id || entry.key,
        scope,
        pos: pos ?? null,
        updatedAt: entry.updatedAt || entry.createdAt || null,
        text,
        lexicalTitle,
        textHash: this.hash(text),
        summary,
        data: {
          key: entry.key,
          category: entry.category,
          note: pickNullableText(entry.note),
          value: entry.value,
        },
      });
    }
    return docs;
  }

  async _collectExperienceDocs(scope: Partial<MemoryScope> | null = null): Promise<MemoryDocument[]> {
    const docs: MemoryDocument[] = [];
    const entries = await this.experience.listEntries(scope);
    for (const entry of entries) {
      if (entry.performance || entry.source === 'execution') continue;
      const lessons = entry.lessons ?? [];
      const tags = entry.tags ?? [];
      const tools = entry.tools ?? [];
      const text = [
        entry.task,
        entry.summary,
        ...lessons,
        ...tags,
        ...tools,
        entry.outcome,
      ].filter(Boolean).join(' ');
      const lessonHint = lessons.length
        ? ` | lessons: ${lessons.slice(0, 2).join('; ')}`
        : '';
      const embedding = entry.embeddingModel === this.rag.embeddingModel
        && Array.isArray(entry.embedding) && entry.embedding.length > 0
        ? entry.embedding : null;
      const meta = inferExperienceMeta(entry, this.getModContext?.() ?? null);
      docs.push({
        docId: `experience:${entry.id}`,
        domain: 'experience',
        id: entry.id,
        scope: normalizeScope(entry.scope),
        pos: null,
        updatedAt: pickNullableText(entry.updatedAt, entry.createdAt),
        text,
        textHash: this.hash(text),
        embedding,
        summary: `[experience/${pickText(entry.outcome, 'completed')}] ${entry.task ?? ''}: ${entry.summary ?? ''}${lessonHint}`,
        data: {
          task: entry.task,
          summary: entry.summary,
          lessons,
          tags,
          tools,
          outcome: entry.outcome,
          attempts: Number(entry.attempts) || 1,
          source: entry.source,
          portability: meta.portability,
          relatedMods: [...meta.relatedMods],
          ...(meta.sourceServer !== undefined ? { sourceServer: meta.sourceServer } : {}),
          ...(meta.sourceWorldId !== undefined ? { sourceWorldId: meta.sourceWorldId } : {}),
        },
      });
    }
    return docs;
  }

  async _collectIncidentDocs(filterScope: Partial<MemoryScope> | null = null): Promise<MemoryDocument[]> {
    const docs: MemoryDocument[] = [];
    const hazards = await this.incidents.activeHazards({
      scope: filterScope,
      limit: this.incidents.hazardLimit,
    });
    for (const hazard of hazards) {
      const scope = normalizeScope(hazard.scope);
      const pos = toVec3(hazard.position) ?? null;
      const text = [
        'hazard danger risk 危险 伤害',
        hazard.sourceName,
        hazard.sourceKind,
        hazard.type,
        truthyText(hazard['evidence']),
      ].filter(Boolean).join(' ');
      docs.push({
        docId: `incident:hazard:${hazard.key}`,
        domain: 'incidents',
        id: hazard.key,
        scope,
        pos,
        updatedAt: hazard.lastAt || null,
        text,
        textHash: this.hash(text),
        summary: `[risk/${pickText(hazard.sourceKind, 'unknown')}] ${pickText(hazard.sourceName, 'hazard')}${posLabel(pos)} (confidence=${String(hazard.confidence)}, count=${String(hazard.count)})`,
        data: {
          kind: 'hazard',
          sourceName: hazard.sourceName,
          sourceKind: hazard.sourceKind,
          confidence: hazard.confidence,
          count: hazard.count,
          radius: hazard.radius,
          evidence: pickValue(hazard['evidence']),
        },
      });
    }

    const incidents = await this.incidents.searchableIncidents(filterScope);
    for (const incident of incidents) {
      const pos = toVec3(incident.position) ?? null;
      const message = truthyText(incident['message']);
      const id = incident.id || incident.at;
      // A shared server-family search may be read by a different player.
      // "self" belongs to the observer, not to the current reader.
      const isDeath = incident.type === 'death';
      const details = incident.details;
      const observedDeath = isDeath && details?.['source'] === 'mineflayer-self-death'
        && details['deathObserved'] === true && details['actorRole'] === 'self';
      const rawActor = observedDeath ? details['actorName'] : null;
      const actorName = typeof rawActor === 'string' && /^[a-zA-Z0-9_]{1,16}$/.test(rawActor)
        ? rawActor : null;
      const confidence = Number.isFinite(incident.confidence) && incident.confidence >= 0 && incident.confidence <= 1
        ? incident.confidence : null;
      const possibleCause = observedDeath && details['causeEvidence'] === 'recent_unconsumed_damage_packet'
        && incident.sourceName !== 'unknown' && Boolean(incident.sourceName)
        && confidence !== null && confidence > 0 && confidence <= 0.6;
      const causeStatus = possibleCause ? 'possible' : observedDeath ? 'unknown' : 'unverified';
      const deathSummary = `victim=${actorName ?? 'unknown'}; ${possibleCause
        ? `causeConfidence=${String(confidence)}; possibleCause=${incident.sourceName}`
        : observedDeath ? 'cause=unknown'
          : `cause=unverified; reportedSource=${incident.sourceName || message || 'unknown'}`}`;
      const text = [
        incident.type,
        incident.sourceName,
        incident.sourceKind,
        message,
        incident.evidence,
        isDeath ? 'death died 死亡 死因' : 'damage hurt 受伤',
        actorName,
      ].filter(Boolean).join(' ');
      docs.push({
        docId: `incident:ev:${id}`,
        domain: 'incidents',
        id,
        scope: normalizeScope(incident.scope),
        pos,
        updatedAt: incident.at || null,
        text,
        textHash: this.hash(text),
        summary: `[incident/${incident.type || 'damage'}] ${isDeath
          ? deathSummary : incident.sourceName || message || 'unknown'}${posLabel(pos)}`,
        data: {
          kind: 'incident',
          type: incident.type,
          sourceName: incident.sourceName || null,
          sourceKind: incident.sourceKind || null,
          message: message || null,
          ...(isDeath ? {
            actorName,
            causeStatus,
            confidence: observedDeath ? (possibleCause ? confidence : 0) : null,
          } : {}),
        },
      });
    }
    return docs;
  }

  async _collectChestDocs(scope: Partial<MemoryScope> | null = null): Promise<MemoryDocument[]> {
    const docs: MemoryDocument[] = [];
    const rows = scope
      ? await this.repository.listChests(scopeKey(scope))
      : await this.repository.listAllChests();
    for (const entry of rows) {
      const scope = normalizeScope(entry.scope);
      const itemPairs = Object.entries(entry.counts)
        .sort((a, b) => b[1] - a[1])
        .map(([name, count]) => `${name}x${String(count)}`);
      const text = [
        'chest container storage 箱子 仓库 物资',
        entry.block,
        entry.title,
        ...Object.keys(entry.counts),
        ...itemPairs.slice(0, 20),
      ].filter(Boolean).join(' ');
      const coordKey = posKey(entry.pos);
      const docId = `chest:${scopeKey(scope)}:${coordKey}`;
      docs.push({
        docId,
        domain: 'chests',
        id: docId.slice('chest:'.length),
        scope,
        pos: entry.pos,
        updatedAt: entry.lastInspectedAt || null,
        text,
        textHash: this.hash(text),
        summary: `[chest/${entry.block || 'chest'}]${posLabel(entry.pos)}: ${itemPairs.slice(0, 8).join(', ') || '(empty)'}`,
        data: {
          block: entry.block,
          title: pickNullableText(entry.title),
          totalItems: entry.totalItems || 0,
          counts: entry.counts,
        },
      });
    }
    return docs;
  }

  async _collectDocuments(options: CollectDocumentsOptions = {}): Promise<CollectedDocuments> {
    const active = normalizeDomains(options.domains);
    const scope = options.scope ?? null;
    const docs: MemoryDocument[] = [];
    if (active.includes('world')) docs.push(...(await this._collectWorldDocs(scope)));
    if (active.includes('experience')) docs.push(...(await this._collectExperienceDocs(scope)));
    if (active.includes('incidents')) docs.push(...(await this._collectIncidentDocs(scope)));
    if (active.includes('chests')) docs.push(...(await this._collectChestDocs(scope)));
    return { domains: active, docs };
  }

  formatContextBlock(hits: readonly ContextHitLike[], options: { maxLines?: number } = {}): string {
    if (!hits.length) return '';
    const maxLines = options.maxLines ?? 10;
    return hits.slice(0, maxLines).map((hit, idx) => {
      const dist = hit.distance !== null && hit.distance !== undefined
        ? ` (${toText(hit.distance)}m)` : '';
      return `${String(idx + 1)}. ${toText(hit.summary)}${dist} [score=${toText(hit.score)}]`;
    }).join('\n');
  }

  async search(options: HubSearchOptions = {}): Promise<HubSearchResult> {
    const scope = options.scope ?? null;
    const allScopes = options.allScopes === true;
    const scopeMode = options.scopeMode ?? 'server';
    const familyPool = scopeMode === 'server' && scope !== null && !allScopes;
    const { domains: activeDomains, docs } = await this._collectDocuments({
      domains: options.domains,
      scope: allScopes || familyPool ? null : scope,
    });
    const searchDocs = familyPool
      ? docs.filter((doc) => {
        if (doc.domain === 'experience') {
          const dataRec = isRecord(doc.data) ? doc.data : {};
          const dynamicCtx = this.getModContext?.() ?? {};
          const resolvedServerKey = options.modContext?.serverKey ?? dynamicCtx.serverKey ?? scope.serverKey;
          const resolvedServerId = options.modContext?.serverId ?? dynamicCtx.serverId;
          const resolvedWorldId = options.modContext?.worldId ?? dynamicCtx.worldId ?? scope.worldId;
          const resolvedDimension = options.modContext?.dimension ?? dynamicCtx.dimension ?? scope.dimension;
          const modCtx: ServerModContext = {
            ...(resolvedServerKey !== undefined ? { serverKey: resolvedServerKey } : {}),
            ...(resolvedServerId !== undefined ? { serverId: resolvedServerId } : {}),
            ...(resolvedWorldId !== undefined ? { worldId: resolvedWorldId } : {}),
            ...(resolvedDimension !== undefined ? { dimension: resolvedDimension } : {}),
            loadedMods: options.modContext?.loadedMods !== undefined ? options.modContext.loadedMods : (dynamicCtx.loadedMods ?? null),
            modListComplete: options.modContext?.modListComplete ?? dynamicCtx.modListComplete ?? false,
          };
          const app = evaluateApplicability(
            {
              portability: (dataRec['portability'] as 'vanilla' | 'mod' | 'server' | 'world' | undefined) ?? 'server',
              relatedMods: Array.isArray(dataRec['relatedMods']) ? (dataRec['relatedMods'] as string[]) : [],
              explicitPortability: false,
              ...(typeof dataRec['sourceServer'] === 'string' ? { sourceServer: dataRec['sourceServer'] } : {}),
              ...(typeof dataRec['sourceWorldId'] === 'string' ? { sourceWorldId: dataRec['sourceWorldId'] } : {}),
              revision: 1,
              updatedAt: doc.updatedAt ?? '',
              inferred: true,
            },
            doc.scope,
            modCtx,
          );
          if (app.status === 'isolated_server' || app.status === 'isolated_world') return false;
          if (!app.applicable && options.includeIncompatible !== true) return false;
          if (app.portability === 'vanilla' || app.portability === 'mod') return true;
        }
        return matchesScopeFamily(doc.scope, scope, 'server');
      })
      : docs;
    const res = await this.rag.search(searchDocs, {
      query: options.query ?? '',
      scope: familyPool ? null : scope,
      allScopes: familyPool ? true : allScopes,
      position: toVec3(options.position),
      limit: options.limit ?? 10,
      minScore: options.minScore ?? 0.05,
      useRemote: options.useRemote,
      scopeMode,
    });
    return {
      ok: true,
      action: 'search',
      mode: res.mode,
      query: (options.query === null || options.query === undefined || options.query === ''
        ? '' : toText(options.query)).trim(),
      domains: activeDomains,
      totalCandidates: res.totalCandidates,
      count: res.hits.length,
      hits: res.hits,
      contextBlock: this.formatContextBlock(res.hits),
    };
  }

  async contextPack(options: ContextPackOptions = {}): Promise<ContextPackResult> {
    const res = await this.search({
      query: options.query ?? '',
      domains: options.domains,
      ...(options.useRemote !== undefined ? { useRemote: options.useRemote } : {}),
      scope: options.scope ?? null,
      allScopes: options.allScopes === true,
      position: options.position,
      limit: options.limit ?? 8,
      minScore: 0.05,
      ...(options.scopeMode !== undefined ? { scopeMode: options.scopeMode } : {}),
    });
    const grouped: Record<MemoryDomain, RagHit[]> = { world: [], experience: [], incidents: [], chests: [] };
    for (const hit of res.hits) {
      if (hit.domain === 'world' || hit.domain === 'experience'
        || hit.domain === 'incidents' || hit.domain === 'chests') {
        grouped[hit.domain].push(hit);
      }
    }
    return {
      ok: true,
      action: 'context_pack',
      ...(this.mods && !options.domains
        ? { modHints: this.mods.hints(toText(options.query ?? '')) }
        : {}),
      mode: res.mode,
      query: res.query,
      count: res.count,
      grouped,
      hits: res.hits,
      contextBlock: res.contextBlock,
    };
  }

  /**
   * Structured cross-domain memory hints for external context providers.
   * Keeps the same filtering/ranking/fallback semantics as `search`/`contextPack`
   * while avoiding parsing the human-readable `contextBlock`.
   */
  async contextHints(options: ContextHintsOptions = {}): Promise<ContextHintsResult> {
    const audience = options.audience === undefined || options.audience === null
      ? null : parseHintAudience(options.audience);
    const defaultLimit = audience ? HINT_AUDIENCE_DEFAULT_LIMITS[audience] : 8;
    const res = await this.search({
      query: options.query ?? '',
      domains: options.domains,
      scope: options.scope ?? null,
      allScopes: options.allScopes === true,
      position: options.position,
      limit: options.limit ?? defaultLimit,
      ...(options.minScore !== undefined ? { minScore: options.minScore } : {}),
      ...(options.useRemote !== undefined ? { useRemote: options.useRemote } : {}),
    });
    const hints: MemoryHint[] = [];
    for (const hit of res.hits) {
      if (!isDomain(hit.domain)) continue;
      hints.push({
        id: `${hit.domain}:${hit.id}`,
        domain: hit.domain,
        docId: hit.docId,
        summary: hit.summary,
        score: hit.score,
        lexicalScore: hit.lexicalScore,
        vectorScore: hit.vectorScore,
        scope: normalizeScope(hit.scope),
        pos: hit.pos ?? null,
        distance: hit.distance ?? null,
        updatedAt: hit.updatedAt ?? null,
        data: hit.data,
      });
    }
    return {
      ok: true,
      action: 'context_hints',
      mode: res.mode,
      query: res.query,
      audience,
      count: hints.length,
      hints,
      contextBlock: res.contextBlock,
    };
  }

  async directiveHints(options: DirectiveHintsOptions = {}): Promise<DirectiveHintsResult> {
    // Keep directive delivery responsive on slow or unavailable remote services.
    const packOptions: ContextPackOptions = {
      scope: options.scope ?? null,
      query: options.query ?? '',
      position: options.position,
      limit: 10,
    };
    const pending = this.contextPack(packOptions);
    void pending.catch(() => null);
    const settled = await finishWithin(pending, 500);
    const pack = settled ?? await this.contextPack({ ...packOptions, useRemote: false });
    const searchResult = await this.experience.searchResult(
      { ...pack, hits: pack.grouped.experience.slice(0, 5) },
      options.scope ?? null,
    );
    const facts = pack.hits.filter((hit) => hit.domain !== 'experience').slice(0, 5);
    return {
      experiences: searchResult.experiences,
      context: [pack.modHints, this.formatContextBlock(facts).slice(0, 1200)].filter(Boolean).join('\n'),
    };
  }

  async reindex(options: ReindexOptions = {}): Promise<ReindexResult> {
    const scope = options.scope ?? null;
    const { domains: activeDomains, docs } = await this._collectDocuments({ domains: options.domains, scope });
    const selected = scope ? docs.filter((doc) => sameScope(doc.scope, scope)) : docs;
    const result = await this.rag.indexDocuments(selected, { background: false });
    return {
      ok: true,
      action: 'reindex',
      domains: activeDomains,
      ...result,
      rag: this.rag.stats(),
    };
  }

  async stats(options: HubStatsOptions = {}): Promise<HubStatsResult> {
    const scope = options.scope ?? null;
    const inScope = (item: { scope: MemoryScope }): boolean => !scope || sameScope(item.scope, scope);
    const worldSum = await this.world.summary(scope);
    const expSum = await this.experience.summary(scope);
    const sk = scope ? scopeKey(scope) : null;
    const incidentRows = await this.repository.listIncidents(sk);
    const candidateRows = await this.repository.listCandidates(sk);
    const hazards = await this.incidents.activeHazards({ scope, limit: 1000 });
    const chestDocs = (await this._collectChestDocs())
      .filter((doc) => !scope || sameScope(doc.scope, scope)).length;
    const episodeRows = await this.repository.listEpisodes(sk ? { scopeKey: sk } : {});
    return {
      ok: true,
      action: 'stats',
      scope,
      episodes: { entries: episodeRows.length, limit: this.episodes.limit },
      domains: {
        world: worldSum,
        experience: expSum,
        incidents: {
          incidents: incidentRows.filter(inScope).length,
          hazards: hazards.length,
          candidates: candidateRows.filter(inScope).length,
        },
        chests: { containers: chestDocs, source: 'sqlite' },
      },
      rag: this.rag.stats(),
    };
  }

  async dispose(): Promise<void> {
    await this.experience.flush();
    await this.rag.flushPending();
  }

  /**
   * Unified MCP/REST action router for `mc_memory`.
   * Preserves every legacy world / incident / experience action while adding
   * unified cross-domain RAG actions: `search`, `rag_search`, `query`, `retrieve`,
   * `context_pack`, `stats`, `rag_status`, `reindex`.
   */
  async handle(
    args: JsonRecord = {},
    scope: Partial<MemoryScope> | null = null,
    context: { position?: unknown } = {},
  ): Promise<unknown> {
    const action = truthyText(args['action'], 'recall').trim().toLowerCase();
    const refPos = pickValue(args['position'], args['pos'], context.position);
    const allScopes = args['allScopes'] === true;

    if (this.mods && ['mods', 'remember_mod', 'forget_mod'].includes(action)) {
      return await this.mods.handle({ ...args, action });
    }

    // Raw episodes are queried deliberately, never fed into embeddings or
    // Worker context. Only the reusable summary participates in RAG.
    if (action === 'episodes') {
      return this.episodes.list({
        scope: allScopes ? null : scope,
        tool: typeof args['tool'] === 'string' ? args['tool'] : undefined,
        target: typeof args['target'] === 'string' ? args['target'] : undefined,
        outcome: typeof args['outcome'] === 'string' ? args['outcome'] : undefined,
        strategy: typeof args['strategy'] === 'string' ? args['strategy'] : undefined,
        experienceId: typeof args['experienceId'] === 'string' ? args['experienceId'] : undefined,
        taskId: typeof args['taskId'] === 'string' ? args['taskId'] : undefined,
        limit: args['limit'],
      });
    }
    if (action === 'clear_episodes') {
      return this.episodes.clear({ confirm: args['confirm'], allScopes: args['allScopes'] }, scope);
    }
    if (action === 'strategy_stats') {
      return this.learning.stats({
        scope: allScopes ? null : scope,
        tool: args['tool'],
        target: args['target'],
        strategy: args['strategy'],
      });
    }

    // 1) Unified cross-domain RAG actions
    if (['search', 'rag_search', 'query', 'retrieve'].includes(action)) {
      return await this.search({
        query: pickText(args['query'], args['task'], args['key']),
        scope,
        domains: args['domains'],
        allScopes,
        position: refPos,
        limit: numericOption(args['limit'], 10),
        minScore: numericOption(args['minScore'], 0.05),
      });
    }
    if (action === 'context_pack') {
      return await this.contextPack({
        query: pickText(args['query'], args['task']),
        domains: args['domains'],
        scope,
        position: refPos,
        limit: numericOption(args['limit'], 8),
        allScopes,
      });
    }
    if (['context_hints', 'memory_hints'].includes(action)) {
      return await this.contextHints({
        query: pickText(args['query'], args['task'], args['key']),
        domains: args['domains'],
        scope,
        position: refPos,
        limit: args['limit'] === undefined || args['limit'] === null
          ? undefined : numericOption(args['limit'], 8),
        minScore: numericOption(args['minScore'], 0.05),
        allScopes,
        audience: parseHintAudience(args['audience']),
      });
    }
    if (action === 'reindex') {
      return await this.reindex({ domains: args['domains'], scope: allScopes ? null : scope });
    }
    if (['stats', 'rag_status', 'hub_stats'].includes(action)) {
      return await this.stats({ scope: allScopes ? null : scope });
    }

    // Preserve the experience-specific response while sharing the same
    // filtering, scoring and remote fallback as all other public searches.
    if (['search_experiences', 'experience_search', 'search_experience'].includes(action)) {
      const res = await this.search({
        query: pickText(args['query'], args['text'], args['task']),
        domains: ['experience'],
        scope,
        allScopes,
        position: refPos,
        limit: numericOption(args['limit'], 5),
        minScore: numericOption(args['minScore'], 0.05),
      });
      return await this.experience.searchResult(res, scope);
    }

    // 2) Experience memory actions
    if ([
      'remember_experience', 'experience_remember', 'experience', 'record',
      'experiences', 'experience_list', 'list_experiences', 'recent_experiences',
      'forget_experience', 'experience_forget', 'delete_experience', 'clear_experiences',
      'experience_stats', 'experience_summary',
    ].includes(action)) {
      return await this.experience.handle(args, scope);
    }

    // 3) Incident / risk memory actions
    if (['incidents', 'deaths', 'recent', 'candidates', 'risks', 'risk_at'].includes(action)) {
      return await this.incidents.handle(args, scope);
    }

    // 4) World memory actions (remember, recall, forget, snapshot, stations, structures, is_protected)
    return await this.world.handle(args, scope ?? {});
  }
}

export async function createMemoryHub(options: MemoryHubOptions): Promise<MemoryHub> {
  const platform = options.platform;
  const logger = options.logger;
  const loggerOption = logger !== undefined ? { logger } : {};
  const episodes = options.episodes ?? new EpisodeMemory(options.repository, {
    ids: platform.ids,
    clock: platform.clock,
    limit: options.maxEpisodes ?? 2000,
  });
  const experience = options.experience ?? new ExperienceMemory(options.repository, {
    episodes,
    ...(options.embedding !== undefined ? { embedding: options.embedding } : {}),
    env: platform.env,
    http: platform.http,
    clock: platform.clock,
    ids: platform.ids,
    ...loggerOption,
    maxEntries: options.maxExperiences ?? 500,
    ...(options.syncRepository !== undefined ? { syncRepository: options.syncRepository } : {}),
    ...(options.getModContext !== undefined ? { getModContext: options.getModContext } : {}),
  });
  const learning = options.learning ?? new TaskLearning(experience, episodes, {
    context: platform.createAsyncContext<JsonRecord>(),
    clock: platform.clock,
    ids: platform.ids,
    ...loggerOption,
    ...(options.currentScope !== undefined ? { currentScope: options.currentScope } : {}),
  });
  const incidents = options.incidents ?? new IncidentMemory(options.repository, {
    clock: platform.clock,
    ids: platform.ids,
    damage: options.damage ?? defaultDamageClassifier,
    ...(options.incidentLimit !== undefined ? { incidentLimit: options.incidentLimit } : {}),
    ...(options.hazardLimit !== undefined ? { hazardLimit: options.hazardLimit } : {}),
    ...(options.candidateLimit !== undefined ? { candidateLimit: options.candidateLimit } : {}),
  });
  const world = options.world ?? new WorldMemory(options.repository, {
    clock: platform.clock,
    ids: platform.ids,
    maxEntries: options.maxEntries ?? 500,
    ...(options.syncRepository !== undefined ? { syncRepository: options.syncRepository } : {}),
    ...(options.getModContext !== undefined ? { getModContext: options.getModContext } : {}),
  });
  const chests = options.chests ?? new ChestMemory(options.repository, { clock: platform.clock });
  const rag = options.rag ?? new RagEngine(options.repository, {
    hashes: platform.hashes,
    env: platform.env,
    http: platform.http,
    ids: platform.ids,
    clock: platform.clock,
    ...loggerOption,
    ...(options.embedding !== undefined ? { embedding: options.embedding } : {}),
    ...(options.maxVectors !== undefined ? { maxVectors: options.maxVectors } : {}),
  });
  await rag.init();
  return new MemoryHub({
    repository: options.repository,
    world,
    episodes,
    experience,
    learning,
    incidents,
    chests,
    rag,
    hash: createHashText(platform.hashes),
    ...(options.mods !== undefined ? { mods: options.mods } : {}),
    ...(options.getModContext !== undefined ? { getModContext: options.getModContext } : {}),
  });
}

export function createMemoryHubFromDeps(
  deps: MemoryDeps,
  options: Omit<MemoryHubOptions, 'repository' | 'platform'> = {},
): Promise<MemoryHub> {
  return createMemoryHub({
    ...options,
    repository: deps.repository,
    platform: deps.platform,
    ...(deps.logger !== undefined && options.logger === undefined ? { logger: deps.logger } : {}),
  });
}
