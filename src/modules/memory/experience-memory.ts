/**
 * Persistent reusable experience memory persisted through the async
 * `MemoryRepository`.
 *
 * Local lexical RAG (word + CJK bigram IDF scoring) always works offline.
 * When an OpenAI-compatible embeddings endpoint is configured, each entry and
 * search query is also embedded and retrieval blends lexical + cosine scores.
 * Remote failures never block recording or retrieval: they fall back to local.
 */
import type { ClockPort, EnvPort, HttpClientPort, IdPort, LoggerPort } from '../../ports/platform.ts';
import { AgentError, CODES } from '../../shared/errors.ts';
import {
  cosineSimilarity,
  normalizeVector,
} from './rag-engine.ts';
import { embeddingConfig, type EmbeddingOptions } from './embedding-config.ts';
import type { EpisodeMemory } from './episodes.ts';
import type { MemoryRepository } from './repository.ts';
import {
  evaluateApplicability,
  extractRelatedModsFromValues,
  inferExperienceMeta,
  nextRevision,
  nextTimestampIso,
  normalizeModIdList,
  normalizePortability,
  type ApplicabilityResult,
  type KnowledgePortability,
  type KnowledgeSyncRepository,
  type ServerModContext,
} from './knowledge-scope.ts';
import { matchesScopeFamily, normalizeScope, sameScope, scopeKey, type MemoryScopeMatchMode } from './scope.ts';
import type {
  EpisodeRecord,
  ExperienceRecord,
  JsonRecord,
  MemoryScope,
  PerformanceRecord,
} from './types.ts';
import {
  asArray,
  errorMessage,
  isRecord,
  pickText,
  pickValue,
  toText,
  truthyText,
} from './deps.ts';

const CJK_RE = /[\u3400-\u9fff]+/g;
const ASCII_WORD_RE = /[a-z0-9_]{2,}/g;

export interface PublicExperienceRecord extends JsonRecord {
  id: string;
  scope: MemoryScope;
  task?: string;
  dedupeKey?: string;
  summary?: string;
  outcome?: string;
  status?: string;
  source?: string;
  directiveId?: string;
  lessons?: string[];
  tags?: string[];
  tools?: string[];
  performance?: PerformanceRecord;
  embeddingModel?: string;
  attempts?: number;
  reuseCount?: number;
  createdAt?: string;
  updatedAt?: string;
  hasEmbedding: boolean;
}

export interface ExperienceMemoryOptions {
  episodes: EpisodeMemory;
  embedding?: EmbeddingOptions;
  env: EnvPort;
  http: HttpClientPort;
  clock: ClockPort;
  ids: IdPort;
  logger?: LoggerPort;
  maxEntries?: number;
  syncRepository?: KnowledgeSyncRepository;
  getModContext?: () => Partial<ServerModContext>;
}

export interface ExperienceRecordInput {
  scope?: Partial<MemoryScope> | null;
  task?: unknown;
  summary?: unknown;
  lessons?: unknown;
  tags?: unknown;
  tools?: unknown;
  outcome?: unknown;
  status?: unknown;
  directiveId?: unknown;
  source?: unknown;
  portability?: unknown;
  relatedMods?: unknown;
  sourceServer?: unknown;
  sourceWorldId?: unknown;
  mcVersion?: unknown;
  modpackFingerprint?: unknown;
  updatedBy?: unknown;
}

export interface ExperienceRecordResult extends JsonRecord {
  ok: true;
  action: 'remember_experience';
  entry: PublicExperienceRecord;
  embedding?: 'pending' | 'local';
  duplicate?: boolean;
}

export interface LearnFacts {
  task?: string;
  performance: PerformanceRecord;
  summary?: string;
  lessons?: readonly string[];
}

export interface ExperienceSearchOptions {
  scope?: Partial<MemoryScope> | null;
  query?: unknown;
  limit?: unknown;
  allScopes?: boolean;
  scopeMode?: MemoryScopeMatchMode;
  modContext?: Partial<ServerModContext> | null;
  includeIncompatible?: boolean;
}

export interface ExperienceSearchItem extends PublicExperienceRecord {
  score: number;
  lexicalScore: number;
  semanticScore: number;
  applicability?: ApplicabilityResult;
}

export interface ExperienceSearchResult extends JsonRecord {
  ok: true;
  action: 'search_experiences';
  scope: MemoryScope;
  query: string;
  count: number;
  retrieval: string;
  experiences: ExperienceSearchItem[];
}

export interface ExperienceListOptions {
  scope?: Partial<MemoryScope> | null;
  limit?: unknown;
  allScopes?: boolean;
  scopeMode?: MemoryScopeMatchMode;
  includeHistory?: boolean;
  modContext?: Partial<ServerModContext> | null;
  includeIncompatible?: boolean;
}

export interface ExperienceListResult extends JsonRecord {
  ok: true;
  action: 'experiences';
  count: number;
  total: number;
  experiences: JsonRecord[];
}

export interface ExperienceForgetOptions {
  id?: unknown;
  scope?: Partial<MemoryScope> | null;
}

export interface ExperienceForgetResult extends JsonRecord {
  ok: boolean;
  action: string;
  removed: number;
}

export interface ExperienceSearchHitInput {
  id?: unknown;
  score?: unknown;
  lexicalScore?: unknown;
  vectorScore?: unknown;
}

export interface ExperienceSearchResultInput {
  hits: readonly ExperienceSearchHitInput[];
  query?: unknown;
  mode?: unknown;
}

export interface ExperienceSearchResultOutput extends JsonRecord {
  ok: true;
  action: 'search_experiences';
  scope: Partial<MemoryScope> | null;
  query: unknown;
  retrieval: unknown;
  experiences: JsonRecord[];
  count: number;
}

export interface ExperienceSummary extends JsonRecord {
  source: 'postgres';
  version: number;
  entries: number;
  embedded: number;
  embedding: {
    mode: string;
    remote: boolean;
    model: string | null;
    urlConfigured: boolean;
    pending: number;
  };
}

function normalizeList(value: unknown): string[] {
  const source = Array.isArray(value) ? asArray(value)
    : typeof value === 'string' && value.trim() ? [value] : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of source) {
    if (item === null || item === undefined) continue;
    const clean = (typeof item === 'string' ? item : toText(item)).trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function mergeUnique(base: unknown, add: unknown): string[] {
  return normalizeList([...asArray(base), ...asArray(add)]);
}

function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  const s = text.toLowerCase();
  for (const match of s.matchAll(ASCII_WORD_RE)) out.add(match[0]);
  for (const run of s.match(CJK_RE) ?? []) {
    if (run.length === 1) out.add(run);
    if (run.length <= 6) out.add(run);
    for (let i = 0; i < run.length - 1; i++) out.add(run.slice(i, i + 2));
  }
  return out;
}

function textOf(entry: ExperienceRecord): string {
  return [
    entry.task,
    entry.summary,
    ...(entry.lessons ?? []),
    ...(entry.tags ?? []),
    ...(entry.tools ?? []),
  ].filter(Boolean).join(' ');
}

function publicEntry(entry: ExperienceRecord): PublicExperienceRecord {
  const { embedding, ...rest } = entry;
  return { ...rest, hasEmbedding: Array.isArray(embedding) && embedding.length > 0 };
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray || bIsArray) {
    if (!aIsArray || !bIsArray) return false;
    const left = asArray(a);
    const right = asArray(b);
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (!deepEqual(left[i], right[i])) return false;
    }
    return true;
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export class ExperienceMemory {
  readonly episodes: EpisodeMemory;
  readonly maxEntries: number;
  readonly embeddingMode: string;
  readonly embeddingUrl: string;
  readonly embeddingModel: string;
  readonly embeddingApiKey: string;
  readonly embeddingTimeoutMs: number;

  private readonly repository: MemoryRepository;
  private readonly http: HttpClientPort;
  private readonly clock: ClockPort;
  private readonly ids: IdPort;
  private readonly logger: LoggerPort | null;
  private readonly syncRepository: KnowledgeSyncRepository | null;
  private readonly getModContext: (() => Partial<ServerModContext>) | null;
  private readonly _pendingEmbeddings = new Set<Promise<void>>();
  private readonly _queryEmbeddingCache = new Map<string, number[]>();

  constructor(repository: MemoryRepository, options: ExperienceMemoryOptions) {
    this.repository = repository;
    this.episodes = options.episodes;
    this.http = options.http;
    this.clock = options.clock;
    this.ids = options.ids;
    this.logger = options.logger ?? null;
    this.syncRepository = options.syncRepository ?? null;
    this.getModContext = options.getModContext ?? null;
    this.maxEntries = Math.max(32, Number(options.maxEntries) || 500);
    const settings = embeddingConfig(options.embedding ?? {}, options.env);
    this.embeddingMode = settings.mode;
    this.embeddingUrl = settings.url;
    this.embeddingModel = settings.model;
    this.embeddingApiKey = settings.apiKey;
    this.embeddingTimeoutMs = settings.timeoutMs;
  }

  private resolveModContext(
    scope: Partial<MemoryScope> | null | undefined,
    override?: Partial<ServerModContext> | null,
  ): ServerModContext {
    const dynamic = this.getModContext?.() ?? {};
    const normScope = scope ? normalizeScope(scope) : null;
    const serverKey = override?.serverKey ?? dynamic.serverKey ?? normScope?.serverKey;
    const serverId = override?.serverId ?? dynamic.serverId;
    const worldId = override?.worldId ?? dynamic.worldId ?? normScope?.worldId;
    const dimension = override?.dimension ?? dynamic.dimension ?? normScope?.dimension;
    const mcVersion = override?.mcVersion ?? dynamic.mcVersion;
    const modpackFingerprint = override?.modpackFingerprint ?? dynamic.modpackFingerprint;
    return {
      ...(serverKey !== undefined ? { serverKey } : {}),
      ...(serverId !== undefined ? { serverId } : {}),
      ...(worldId !== undefined ? { worldId } : {}),
      ...(dimension !== undefined ? { dimension } : {}),
      ...(mcVersion !== undefined ? { mcVersion } : {}),
      ...(modpackFingerprint !== undefined ? { modpackFingerprint } : {}),
      loadedMods: override?.loadedMods !== undefined ? override.loadedMods : (dynamic.loadedMods ?? null),
      modListComplete: override?.modListComplete ?? dynamic.modListComplete ?? false,
    };
  }

  async listEntries(
    scope: Partial<MemoryScope> | null = null,
    scopeMode: MemoryScopeMatchMode = 'exact',
    filterOptions?: { modContext?: Partial<ServerModContext> | null; includeIncompatible?: boolean },
  ): Promise<ExperienceRecord[]> {
    if (!scope) return this.repository.listExperiences(null);
    const normalized = normalizeScope(scope);
    if (scopeMode === 'server') {
      const rows = await this.repository.listExperiences(null);
      const ctx = this.resolveModContext(normalized, filterOptions?.modContext);
      const includeIncompatible = filterOptions?.includeIncompatible === true;
      return rows.filter((entry) => {
        const meta = inferExperienceMeta(entry, ctx);
        const app = evaluateApplicability(meta, entry.scope, ctx);
        // Server/world scoped records must match server/world family strictly.
        if (meta.portability === 'world' || meta.portability === 'server') {
          return app.applicable && matchesScopeFamily(entry.scope, normalized, 'server');
        }
        // Portable vanilla/mod records: honor dimension match when recorded on a specific dimension.
        const entryDim = normalizeScope(entry.scope).dimension;
        if (entryDim !== normalized.dimension && entry.scope.serverKey !== 'global') {
          // Cross-server portable experiences may still be reused across dimensions if marked explicit.
          if (!meta.explicitPortability) return false;
        }
        return app.applicable || (includeIncompatible && app.status === 'incompatible_missing_mods');
      });
    }
    const rows = await this.repository.listExperiences(scopeKey(normalized));
    return rows.filter((entry) => sameScope(entry.scope, normalized));
  }

  private remoteEnabled(): boolean {
    return !['local', 'off', 'none', 'disabled'].includes(this.embeddingMode)
      && Boolean(this.embeddingUrl);
  }

  /**
   * Record or refine a reusable experience. Identical tasks within the same
   * scope and outcome update the existing entry and merge lessons/tags instead
   * of creating duplicate memories. Remote embedding runs asynchronously; local
   * RAG is available immediately.
   */
  async record(input: ExperienceRecordInput = {}): Promise<ExperienceRecordResult | null> {
    const cleanTask = (input.task ? toText(input.task) : '').trim().slice(0, 500);
    const cleanSummary = (input.summary ? toText(input.summary) : '').trim().slice(0, 2000);
    if (!cleanTask && !cleanSummary) return null;
    const normalizedScope = normalizeScope(input.scope);
    const taskText = cleanTask || cleanSummary.slice(0, 160);
    const dedupeKey = taskText.toLowerCase().replace(/\s+/g, ' ').trim();
    const at = this.clock.nowIso();
    const cleanOutcome = (truthyText(input.outcome) || truthyText(input.status) || 'completed').trim().toLowerCase();
    const lessonList = normalizeList(input.lessons);
    const claimText = `${cleanTask} ${cleanSummary} ${lessonList.join(' ')}`;
    const transientBugClaim = [
      /(已弃用|废弃|停止使用|禁用)\s*(mc_|预设|该预设)/,
      /(mc_\w+|预设).{0,16}(有\s*bug|是坏的|工具\s*bug|MCP\s*bug|MCP\s*缺陷|被锁死)/i,
      /DANGER_LOW_HEALTH.{0,24}(只能|锁死|不能寻路|拒绝寻路)/i,
      /MCP\s*(的)?\s*bug/i,
      /mc_survival_iron.{0,14}(连续失败|不要用|别用|失败率高)/i,
      /mc_dig.{0,14}(不捡掉落|不自动捡|必须.{0,6}mc_get)/i,
      /装水.{0,16}(不被识别|只认 bucket|只支持水桶)/i,
    ].some((re) => re.test(claimText));
    if (transientBugClaim) {
      throw new AgentError(
        CODES.INVALID_ARGS,
        '拒绝把 MCP/工具的临时 bug、保护拦截或弃用某工具的结论写入长期经验（修复后会误导后续模型）',
        { hint: '请改写为稳定的游戏规则/配方/地形结论；已过时的旧经验用 action:"forget_experience" 按 id 或 task 删除。' },
      );
    }
    const tagList = normalizeList(input.tags);
    const toolList = normalizeList(input.tools);
    const sourceStr = input.source === undefined ? 'worker_report' : toText(input.source);
    const directive = input.directiveId === null || input.directiveId === undefined
      ? null : toText(input.directiveId);
    const modCtx = this.resolveModContext(normalizedScope);
    const explicitPort = normalizePortability(input.portability);
    const explicitMods = normalizeModIdList(input.relatedMods);
    const extractedMods = extractRelatedModsFromValues(
      [cleanTask, cleanSummary, lessonList, toolList],
      tagList,
      modCtx.loadedMods,
    );
    const combinedMods = normalizeModIdList([...explicitMods, ...extractedMods]);
    const hasExplicitPort = explicitPort !== undefined;
    const derivedPortability: KnowledgePortability = explicitPort
      ?? (combinedMods.length > 0 ? 'mod' : normalizedScope.serverKey === 'global' ? 'vanilla' : 'server');
    const sourceServer = truthyText(input.sourceServer)
      || (modCtx.serverId ?? '')
      || (normalizedScope.serverKey !== 'global' ? normalizedScope.serverKey : '');
    const sourceWorldId = truthyText(input.sourceWorldId)
      || (modCtx.worldId ?? '')
      || (normalizedScope.worldId ?? '');
    const mcVersion = truthyText(input.mcVersion) || (modCtx.mcVersion ?? '');
    const modpackFingerprint = truthyText(input.modpackFingerprint) || (modCtx.modpackFingerprint ?? '');
    const updatedBy = truthyText(input.updatedBy) || sourceStr;

    const entries = await this.listEntries(normalizedScope);
    let entry: ExperienceRecord | undefined = entries.find((item) => (
      !item.performance && item.dedupeKey === dedupeKey
      && sameScope(item.scope, normalizedScope)
      && item.outcome === cleanOutcome
    ));

    if (entry) {
      if (directive !== null) {
        const history = await this.episodes.history(entry.id);
        const duplicate = history.some((row) => (
          row.directiveId === directive
          && row['summary'] === cleanSummary
          && row.source === sourceStr
          && deepEqual(row['tags'], tagList)
          && deepEqual(row['lessons'], lessonList)
          && deepEqual(row['tools'], toolList)
        ));
        if (duplicate) {
          return { ok: true, action: 'remember_experience', entry: publicEntry(entry), duplicate: true };
        }
      }
      const nextTask = cleanTask || entry.task;
      if (nextTask !== undefined) entry.task = nextTask;
      const nextSummary = cleanSummary || entry.summary;
      if (nextSummary !== undefined) entry.summary = nextSummary;
      entry.lessons = mergeUnique(entry.lessons, lessonList);
      entry.tags = mergeUnique(entry.tags, tagList);
      entry.tools = mergeUnique(entry.tools, toolList);
      entry.outcome = cleanOutcome;
      entry.status = truthyText(input.status) || cleanOutcome;
      const existingMeta = inferExperienceMeta(entry, modCtx);
      const nextMods = normalizeModIdList([...existingMeta.relatedMods, ...combinedMods]);
      entry.relatedMods = nextMods;
      entry.portability = hasExplicitPort
        ? derivedPortability
        : (nextMods.length > 0 && existingMeta.portability === 'vanilla' && !existingMeta.explicitPortability
          ? 'mod'
          : existingMeta.portability);
      entry.explicitPortability = hasExplicitPort || existingMeta.explicitPortability;
      if (sourceServer) entry.sourceServer = sourceServer;
      if (sourceWorldId) entry.sourceWorldId = sourceWorldId;
      if (mcVersion) entry.mcVersion = mcVersion;
      if (modpackFingerprint) entry.modpackFingerprint = modpackFingerprint;
      entry.revision = nextRevision(entry.revision);
      entry.updatedBy = updatedBy;
      entry.updatedAt = nextTimestampIso(this.clock.nowMs(), entry.updatedAt);
      entry.attempts = (Number(entry.attempts) || 1) + 1;
      if (directive !== null) entry.directiveId = directive;
      else delete entry.directiveId;
      entry.source = sourceStr;
    } else {
      entry = {
        id: `exp-${this.ids.uuid().slice(0, 10)}`,
        dedupeKey,
        scope: normalizedScope,
        task: taskText,
        summary: cleanSummary,
        lessons: lessonList,
        tags: tagList,
        tools: toolList,
        outcome: cleanOutcome,
        status: truthyText(input.status) || cleanOutcome,
        ...(directive !== null ? { directiveId: directive } : {}),
        source: sourceStr,
        portability: derivedPortability,
        relatedMods: combinedMods,
        explicitPortability: hasExplicitPort,
        ...(sourceServer ? { sourceServer } : {}),
        ...(sourceWorldId ? { sourceWorldId } : {}),
        ...(mcVersion ? { mcVersion } : {}),
        ...(modpackFingerprint ? { modpackFingerprint } : {}),
        revision: 1,
        updatedBy,
        createdAt: at,
        updatedAt: at,
        attempts: 1,
        reuseCount: 0,
      };
    }

    const attempt: JsonRecord = {
      at,
      summary: cleanSummary,
      outcome: cleanOutcome,
      lessons: lessonList,
      tags: tagList,
      tools: toolList,
      ...(directive !== null ? { directiveId: directive } : {}),
      source: sourceStr,
    };
    await this.episodes.append({
      kind: 'report',
      scope: normalizedScope,
      task: taskText,
      experienceId: entry.id,
      ...attempt,
    });

    // The searchable text changed; never keep a stale vector.
    delete entry.embedding;
    delete entry.embeddingModel;
    await this.repository.upsertExperience(entry);
    await this.repository.trimExperiences(this.maxEntries);
    const remote = this.remoteEnabled();
    if (remote) this._scheduleEmbedding(entry.id, entry.updatedAt ?? at);
    return {
      ok: true,
      action: 'remember_experience',
      entry: publicEntry(entry),
      embedding: remote ? 'pending' : 'local',
    };
  }

  // Only server-side execution hooks call this method. Neither manual memory
  // writes nor model-authored reports may set performance counters.
  async learn(episode: EpisodeRecord, facts: LearnFacts): Promise<void> {
    const id = episode.experienceId;
    if (!id) throw new AgentError(CODES.INVALID_ARGS, 'learn requires an episode with experienceId');
    const previous = await this.repository.getExperience(id);
    const performance = facts.performance;
    const episodeTools = typeof episode.tool === 'string' ? [episode.tool] : [];
    const episodeTags = [episode.target, episode.strategy].filter((value): value is string => (
      typeof value === 'string'
    ));
    const nextTask = facts.task ?? previous?.task;
    const nextSummary = facts.summary ?? previous?.summary;
    const entry: ExperienceRecord = {
      ...(previous ?? {}),
      id,
      scope: normalizeScope(previous?.scope ?? episode.scope),
      ...(nextTask !== undefined ? { task: nextTask } : {}),
      ...(nextSummary !== undefined ? { summary: nextSummary } : {}),
      lessons: mergeUnique(previous?.lessons, facts.lessons ?? []),
      performance,
      source: 'execution',
      ...(episode.outcome !== undefined
        ? { outcome: episode.outcome }
        : previous?.outcome !== undefined ? { outcome: previous.outcome } : {}),
      ...(typeof performance.attempts === 'number' ? { attempts: performance.attempts } : {}),
      tools: mergeUnique(previous?.tools, episodeTools),
      tags: mergeUnique(previous?.tags, episodeTags),
      createdAt: previous?.createdAt ?? episode.at,
      updatedAt: episode.at,
      reuseCount: previous?.reuseCount ?? 0,
    };
    const previousText = previous ? textOf(previous) : null;
    const nextText = textOf(entry);
    const canReuseEmbedding = previous !== null && previousText === nextText
      && Array.isArray(previous.embedding) && previous.embedding.length > 0
      && previous.embeddingModel === this.embeddingModel;
    if (!canReuseEmbedding) {
      delete entry.embedding;
      delete entry.embeddingModel;
    }
    await this.repository.upsertExperience(entry);
    await this.repository.trimExperiences(this.maxEntries);
    if (!canReuseEmbedding && this.remoteEnabled()) {
      this._scheduleEmbedding(entry.id, entry.updatedAt ?? episode.at);
    }
  }

  private _scheduleEmbedding(id: string, updatedAt: string): void {
    const job: Promise<void> = this._embedEntry(id, updatedAt)
      .catch((error: unknown) => {
        this.logger?.debug(`experience embedding failed (${id}): ${errorMessage(error)}`);
      })
      .finally(() => {
        this._pendingEmbeddings.delete(job);
      });
    this._pendingEmbeddings.add(job);
  }

  private async _embedEntry(id: string, expectedUpdatedAt: string): Promise<void> {
    const entry = await this.repository.getExperience(id);
    if (!entry) return;
    const input = textOf(entry);
    const vectors = await this._embedTexts([input]);
    const vector = vectors?.[0] ?? null;
    if (!vector) return;
    const current = await this.repository.getExperience(id);
    if (!current) return;
    if (current.updatedAt !== expectedUpdatedAt || textOf(current) !== input) return;
    current.embedding = vector;
    current.embeddingModel = this.embeddingModel;
    await this.repository.upsertExperience(current);
  }

  private endpointUrl(): string {
    const raw = this.embeddingUrl.replace(/\/+$/, '');
    if (/\/embeddings$/i.test(raw)) return raw;
    if (/\/v1$/i.test(raw)) return `${raw}/embeddings`;
    return `${raw}/v1/embeddings`;
  }

  private async _embedTexts(texts: readonly string[]): Promise<(number[] | null)[] | null> {
    if (!this.remoteEnabled() || !texts.length) return null;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.embeddingApiKey) headers['Authorization'] = `Bearer ${this.embeddingApiKey}`;
    const response = await this.http.fetch(this.endpointUrl(), {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: this.embeddingModel, input: texts }),
      timeoutMs: this.embeddingTimeoutMs,
    });
    if (!response.ok) throw new Error(`embedding HTTP ${String(response.status)}`);
    const json = await response.json();
    let raw: readonly unknown[] = [];
    if (isRecord(json) && Array.isArray(json['data'])) {
      raw = asArray(json['data'])
        .map((item, position) => ({
          item,
          position,
          index: isRecord(item) ? Number(item['index'] ?? position) : position,
        }))
        .sort((a, b) => (Number.isFinite(a.index) ? a.index : a.position)
          - (Number.isFinite(b.index) ? b.index : b.position))
        .map(({ item }) => (isRecord(item) ? item['embedding'] : undefined));
    } else if (isRecord(json) && Array.isArray(json['embeddings'])) {
      raw = asArray(json['embeddings']);
    } else if (isRecord(json) && Array.isArray(json['embedding'])) {
      raw = [json['embedding']];
    }
    if (raw.length !== texts.length) {
      throw new Error(`embedding response count mismatch (${String(raw.length)} != ${String(texts.length)})`);
    }
    const vectors: number[][] = [];
    for (const item of raw) {
      const vector = normalizeVector(item);
      if (!vector) throw new Error('embedding response contained invalid vector');
      vectors.push(vector);
    }
    return vectors;
  }

  private async _queryEmbedding(query: string): Promise<number[] | null> {
    if (!this.remoteEnabled() || !query) return null;
    const cached = this._queryEmbeddingCache.get(query);
    if (cached) return cached;
    try {
      const vectors = await this._embedTexts([query]);
      const vector = vectors?.[0] ?? null;
      if (vector) {
        this._queryEmbeddingCache.set(query, vector);
        if (this._queryEmbeddingCache.size > 200) {
          const oldest = this._queryEmbeddingCache.keys().next().value;
          if (oldest !== undefined) this._queryEmbeddingCache.delete(oldest);
        }
      }
      return vector;
    } catch (error) {
      this.logger?.debug(`experience query embedding failed, using local RAG: ${errorMessage(error)}`);
      return null;
    }
  }

  async flush(): Promise<void> {
    if (!this._pendingEmbeddings.size) return;
    await Promise.allSettled([...this._pendingEmbeddings]);
  }

  async search(options: ExperienceSearchOptions = {}): Promise<ExperienceSearchResult> {
    const normalizedScope = normalizeScope(options.scope);
    const q = options.query === null || options.query === undefined || options.query === ''
      ? '' : toText(options.query).trim();
    const allScopes = options.allScopes === true;
    const scopeMode = options.scopeMode ?? 'server';
    const includeIncompatible = options.includeIncompatible === true;
    const modCtx = this.resolveModContext(normalizedScope, options.modContext);
    const queryTokens = [...tokenize(q)];
    const entries = (await this.listEntries(
      allScopes ? null : normalizedScope,
      allScopes ? 'exact' : scopeMode,
      { modContext: modCtx, includeIncompatible },
    )).filter((e) => !e.performance && e.source !== 'execution');
    if (!entries.length) {
      return {
        ok: true,
        action: 'search_experiences',
        scope: normalizedScope,
        query: q,
        count: 0,
        experiences: [],
        retrieval: 'local_lexical',
      };
    }

    const docs = entries.map((entry) => ({ entry, tokens: tokenize(textOf(entry)) }));
    const df = new Map<string, number>();
    for (const token of queryTokens) {
      let count = 0;
      for (const doc of docs) if (doc.tokens.has(token)) count++;
      df.set(token, count);
    }
    const weights = new Map(queryTokens.map((token) => [
      token,
      Math.log(1 + (docs.length + 1) / ((df.get(token) ?? 0) + 1)),
    ]));
    const totalWeight = queryTokens.reduce((sum, token) => sum + (weights.get(token) ?? 0), 0);
    const qLower = q.toLowerCase();
    const embeddable = docs.some(({ entry }) => (
      entry.embeddingModel === this.embeddingModel
      && Array.isArray(entry.embedding)
      && entry.embedding.length > 0
    ));
    const queryVector = embeddable && q ? await this._queryEmbedding(q) : null;
    const semanticUsed = queryVector !== null && docs.some(({ entry }) => (
      entry.embeddingModel === this.embeddingModel
      && Array.isArray(entry.embedding)
      && entry.embedding.length === queryVector.length
    ));

    const ranked = docs.map(({ entry, tokens }) => {
      let matched = 0;
      for (const token of queryTokens) {
        if (tokens.has(token)) matched += weights.get(token) ?? 0;
      }
      let lexical = totalWeight > 0 ? matched / totalWeight : 0;
      const haystack = textOf(entry).toLowerCase();
      if (qLower.length >= 2 && haystack.includes(qLower)) lexical = Math.min(1, lexical + 0.15);
      if (qLower && (entry.tags ?? []).some((tag) => qLower.includes(tag.toLowerCase()))) {
        lexical = Math.min(1, lexical + 0.1);
      }
      let semantic = 0;
      if (queryVector && entry.embeddingModel === this.embeddingModel
        && Array.isArray(entry.embedding) && entry.embedding.length === queryVector.length) {
        semantic = Math.max(0, cosineSimilarity(queryVector, entry.embedding));
      }
      let score = semanticUsed && semantic > 0 ? lexical * 0.65 + semantic * 0.35 : lexical;
      const meta = inferExperienceMeta(entry, modCtx);
      const applicability = evaluateApplicability(meta, entry.scope, modCtx);
      if (applicability.weight < 1) {
        score *= applicability.weight > 0 ? applicability.weight : 0.25;
      }
      if (!sameScope(entry.scope, normalizedScope) && (allScopes || scopeMode === 'server')) score *= 0.9;
      return { entry, score, lexical, semantic, meta, applicability };
    }).filter((item) => item.score > 0 && (includeIncompatible || item.applicability.applicable || allScopes))
      .sort((a, b) => b.score - a.score
        || (b.entry.updatedAt ?? '').localeCompare(a.entry.updatedAt ?? ''));

    const max = Math.max(1, Math.min(50, Number(options.limit) || 5));
    const top = ranked.slice(0, max);
    if (top.length) {
      for (const item of top) {
        item.entry.reuseCount = (Number(item.entry.reuseCount) || 0) + 1;
        await this.repository.upsertExperience(item.entry);
      }
    }
    return {
      ok: true,
      action: 'search_experiences',
      scope: normalizedScope,
      query: q,
      count: top.length,
      retrieval: semanticUsed ? 'hybrid_local_lexical+remote_embedding' : 'local_lexical',
      experiences: top.map((item) => ({
        ...publicEntry(item.entry),
        portability: item.meta.portability,
        relatedMods: [...item.meta.relatedMods],
        applicability: item.applicability,
        score: round3(item.score),
        lexicalScore: round3(item.lexical),
        semanticScore: round3(item.semantic),
      })),
    };
  }

  async list(options: ExperienceListOptions = {}): Promise<ExperienceListResult> {
    const normalizedScope = options.scope ? normalizeScope(options.scope) : null;
    const allScopes = options.allScopes === true;
    const scopeMode = options.scopeMode ?? 'exact';
    const modCtx = this.resolveModContext(normalizedScope, options.modContext);
    let entries = await this.listEntries(
      allScopes || !normalizedScope ? null : normalizedScope,
      scopeMode,
      { modContext: modCtx, includeIncompatible: options.includeIncompatible === true },
    );
    if (!allScopes && normalizedScope && scopeMode === 'exact') {
      entries = entries.filter((entry) => sameScope(entry.scope, normalizedScope));
    }
    entries = [...entries].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    const max = Math.max(1, Math.min(200, Number(options.limit) || 20));
    const experiences: JsonRecord[] = [];
    const includeHistory = options.includeHistory !== false;
    for (const entry of entries.slice(0, max)) {
      const meta = inferExperienceMeta(entry, modCtx);
      const applicability = evaluateApplicability(meta, entry.scope, modCtx);
      experiences.push({
        ...publicEntry(entry),
        portability: meta.portability,
        relatedMods: [...meta.relatedMods],
        applicability,
        ...(includeHistory ? { history: await this.episodes.history(entry.id) } : {}),
      });
    }
    return {
      ok: true,
      action: 'experiences',
      count: Math.min(entries.length, max),
      total: entries.length,
      experiences,
    };
  }

  async forget(options: ExperienceForgetOptions = {}): Promise<ExperienceForgetResult> {
    const rawId = options.id;
    if (typeof rawId !== 'string' || !rawId.trim()) {
      throw new AgentError(CODES.INVALID_ARGS, 'forget_experience requires a non-empty id');
    }
    const id = rawId.trim();
    const scope = options.scope ?? null;
    const entry = await this.repository.getExperience(id);
    if (!entry || (scope && !matchesScopeFamily(entry.scope, scope, 'server'))) {
      return { ok: false, action: 'forget_experience', removed: 0 };
    }
    if (this.syncRepository) {
      const existingTomb = await this.syncRepository.getTombstone('experiences', id);
      const meta = inferExperienceMeta(entry, this.resolveModContext(entry.scope));
      const deleteRev = nextRevision(entry.revision, existingTomb?.revision);
      const deletedAt = nextTimestampIso(this.clock.nowMs(), entry.updatedAt, existingTomb?.deletedAt);
      await this.syncRepository.upsertTombstone({
        collection: 'experiences',
        key: id,
        scopeKey: scopeKey(entry.scope),
        ...(meta.sourceServer !== undefined ? { sourceServer: meta.sourceServer } : {}),
        ...(meta.sourceWorldId !== undefined ? { sourceWorldId: meta.sourceWorldId } : {}),
        portability: meta.portability,
        revision: deleteRev,
        deletedAt,
        reason: 'forget_experience',
      });
    }
    const removed = await this.repository.deleteExperiences([id]);
    return { ok: removed > 0, action: 'forget_experience', removed };
  }

  async searchResult(
    result: ExperienceSearchResultInput,
    scope: Partial<MemoryScope> | null = null,
  ): Promise<ExperienceSearchResultOutput> {
    const experiences: JsonRecord[] = [];
    for (const hit of result.hits) {
      if (typeof hit.id !== 'string' || !hit.id) continue;
      const entry = await this.repository.getExperience(hit.id);
      if (!entry) continue;
      entry.reuseCount = (Number(entry.reuseCount) || 0) + 1;
      await this.repository.upsertExperience(entry);
      const compact = publicEntry(entry);
      experiences.push({
        ...compact,
        score: hit.score,
        lexicalScore: hit.lexicalScore,
        semanticScore: hit.vectorScore,
      });
    }
    return {
      ok: true,
      action: 'search_experiences',
      scope,
      query: typeof result.query === 'string' ? result.query : toText(result.query),
      retrieval: typeof result.mode === 'string' ? result.mode : 'local_bm25',
      experiences,
      count: experiences.length,
    };
  }

  async summary(scope: Partial<MemoryScope> | null = null): Promise<ExperienceSummary> {
    const entries = await this.listEntries(scope);
    const embedded = entries.filter((entry) => (
      Array.isArray(entry.embedding) && entry.embedding.length > 0
    )).length;
    return {
      source: 'postgres',
      version: 2,
      entries: entries.length,
      embedded,
      embedding: {
        mode: this.embeddingMode,
        remote: this.remoteEnabled(),
        model: this.remoteEnabled() ? this.embeddingModel : null,
        urlConfigured: Boolean(this.embeddingUrl),
        pending: this._pendingEmbeddings.size,
      },
    };
  }

  async handle(args: JsonRecord = {}, scope: Partial<MemoryScope> | null = {}): Promise<JsonRecord> {
    const action = truthyText(args['action'], 'search_experiences').trim().toLowerCase();
    if (['remember_experience', 'experience_remember', 'experience', 'record'].includes(action)) {
      const data = isRecord(args['data']) ? args['data'] : null;
      const recorded = await this.record({
        scope,
        task: pickValue(args['task'], args['goal'], args['query']),
        summary: pickValue(args['summary'], args['note'], args['text']),
        lessons: pickValue(args['lessons'], args['lesson'], data?.['lessons']),
        tags: pickValue(args['tags'], data?.['tags']),
        tools: pickValue(args['tools'], data?.['tools']),
        outcome: pickValue(args['outcome'], args['status'], 'completed'),
        status: pickValue(args['status'], args['outcome'], 'completed'),
        directiveId: args['directiveId'] ?? null,
        source: 'manual',
        portability: args['portability'],
        relatedMods: args['relatedMods'],
      });
      if (!recorded) throw new Error('remember_experience requires task or summary');
      return recorded;
    }
    if (['search_experiences', 'experience_search', 'search_experience', 'rag_search'].includes(action)) {
      return this.search({
        scope,
        query: pickText(args['query'], args['text'], args['task']),
        limit: args['limit'] ?? 5,
        allScopes: args['allScopes'] === true,
        scopeMode: args['strictScope'] === true ? 'exact' : 'server',
        includeIncompatible: args['includeIncompatible'] === true,
      });
    }
    if (['experiences', 'experience_list', 'list_experiences', 'recent_experiences'].includes(action)) {
      return this.list({
        scope,
        limit: args['limit'] ?? 20,
        allScopes: args['allScopes'] === true,
        includeIncompatible: args['includeIncompatible'] === true,
      });
    }
    if (['forget_experience', 'experience_forget', 'delete_experience'].includes(action)) {
      return this.forget({ id: args['id'], scope });
    }
    if (action === 'clear_experiences') {
      if (!scope?.serverKey || !scope.dimension || args['confirm'] !== true || args['allScopes']) {
        throw new AgentError(CODES.INVALID_ARGS, 'clear_experiences requires confirm=true and a single current scope');
      }
      const normalized = normalizeScope(scope);
      const entries = (await this.listEntries(normalized)).filter((entry) => sameScope(entry.scope, normalized));
      if (this.syncRepository) {
        const modCtx = this.resolveModContext(normalized);
        for (const entry of entries) {
          const existingTomb = await this.syncRepository.getTombstone('experiences', entry.id);
          const meta = inferExperienceMeta(entry, modCtx);
          await this.syncRepository.upsertTombstone({
            collection: 'experiences',
            key: entry.id,
            scopeKey: scopeKey(entry.scope),
            ...(meta.sourceServer !== undefined ? { sourceServer: meta.sourceServer } : {}),
            ...(meta.sourceWorldId !== undefined ? { sourceWorldId: meta.sourceWorldId } : {}),
            portability: meta.portability,
            revision: nextRevision(entry.revision, existingTomb?.revision),
            deletedAt: nextTimestampIso(this.clock.nowMs(), entry.updatedAt, existingTomb?.deletedAt),
            reason: 'clear_experiences',
          });
        }
      }
      const ids = entries.map((entry) => entry.id);
      const removed = ids.length ? await this.repository.deleteExperiences(ids) : 0;
      return { ok: removed > 0, action, removed, scope: normalized };
    }
    if (['experience_stats', 'experience_summary', 'rag_status'].includes(action)) {
      return {
        ok: true,
        action: 'experience_stats',
        ...(await this.summary(args['allScopes'] === true ? null : scope)),
      };
    }
    throw new Error(`Unknown experience action "${String(args['action'])}"`);
  }
}
