/**
 * Persistent reusable experience memory for Worker task completions.
 *
 * Local lexical RAG (word + CJK bigram IDF scoring) always works offline.
 * When an OpenAI-compatible embeddings endpoint is configured, each entry and
 * search query is also embedded and retrieval blends lexical + cosine scores.
 * Remote failures never block recording or retrieval: they fall back to local.
 */
import { EpisodeMemory } from './memory/episodes.js';
import { embeddingConfig } from './memory/embedding-config.js';
import { AgentError, CODES } from './errors.js';
import { normalizeScope, sameScope } from './memory/scope.js';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const CJK_RE = /[\u3400-\u9fff]+/g;
const ASCII_WORD_RE = /[a-z0-9_]{2,}/g;

function now() {
  return new Date().toISOString();
}

function safeJson(file) {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  } catch {
    return null;
  }
}

function normalizeList(value) {
  const source = Array.isArray(value) ? value : (typeof value === 'string' && value.trim() ? [value] : []);
  const out = [];
  const seen = new Set();
  for (const item of source) {
    const clean = String(item ?? '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function mergeUnique(base, add) {
  return normalizeList([...(Array.isArray(base) ? base : []), ...(Array.isArray(add) ? add : [])]);
}

function tokenize(text) {
  const out = new Set();
  const s = String(text || '').toLowerCase();
  for (const match of s.matchAll(ASCII_WORD_RE)) out.add(match[0]);
  for (const run of s.match(CJK_RE) || []) {
    if (run.length === 1) out.add(run);
    if (run.length <= 6) out.add(run);
    for (let i = 0; i < run.length - 1; i++) out.add(run.slice(i, i + 2));
  }
  return out;
}

function textOf(entry) {
  return [
    entry.task,
    entry.summary,
    ...(Array.isArray(entry.lessons) ? entry.lessons : []),
    ...(Array.isArray(entry.tags) ? entry.tags : []),
    ...(Array.isArray(entry.tools) ? entry.tools : []),
  ].filter(Boolean).join(' ');
}

function normalizeVector(vector) {
  if (!Array.isArray(vector) || !vector.length) return null;
  const nums = vector.map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  let norm = 0;
  for (const n of nums) norm += n * n;
  norm = Math.sqrt(norm);
  if (!norm) return null;
  return nums.map((n) => Math.round((n / norm) * 1e6) / 1e6);
}

function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

function publicEntry(entry) {
  if (!entry) return null;
  const { embedding, ...rest } = entry;
  return { ...rest, hasEmbedding: Array.isArray(embedding) && embedding.length > 0 };
}

export class ExperienceMemory {
  constructor(file, { maxEntries = 500, episodes, embedding = {}, logger = null, fetchImpl = globalThis.fetch } = {}) {
    this.file = file;
    this.maxEntries = Math.max(32, Number(maxEntries) || 500);
    this.logger = logger;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    const settings = embeddingConfig(embedding);
    this.embeddingMode = settings.mode;
    this.embeddingUrl = settings.url;
    this.embeddingModel = settings.model;
    this.embeddingApiKey = settings.apiKey;
    this.embeddingTimeoutMs = settings.timeoutMs;
    this._pendingEmbeddings = new Set();
    this._queryEmbeddingCache = new Map();
    const existing = file && existsSync(file);
    const loaded = existing ? safeJson(file) : null;
    if (existing && (!Array.isArray(loaded?.entries) || ![1, 2].includes(loaded?.version ?? 1))) {
      this.storageError = new Error('Cannot read experience memory safely. Original file left untouched.');
      this.logger?.warn?.(this.storageError.message);
    }
    this.data = (this.storageError || !loaded) ? { version: 2, entries: [] } : loaded;
    const episodeFile = file && (path.basename(file) === 'experience-memory.json'
      ? path.join(path.dirname(file), 'task-episodes.json') : file + '.episodes.json');
    this.episodes = episodes || new EpisodeMemory(episodeFile);
    if ((this.data.version ?? 1) === 1 && this.data.entries.length) {
      // Write the backup and the separate ledger first. A second launch can
      // resume an interrupted import using deterministic legacy episode ids.
      try {
        const backup = file + '.v1.bak';
        if (!existsSync(backup)) copyFileSync(file, backup);
        this.episodes.importHistory(this.data.entries);
        for (const entry of this.data.entries) delete entry.history;
        this.data.version = 2;
        this._write();
      } catch (error) {
        this.storageError = error;
        this.logger?.warn?.('Experience migration deferred', error.message);
      }
    }
  }

  _checkWritable() {
    if (this.storageError) throw this.storageError;
    if (this.episodes.readError) throw this.episodes.readError;
  }

  _remoteEnabled() {
    return !['local', 'off', 'none', 'disabled'].includes(this.embeddingMode)
      && Boolean(this.embeddingUrl)
      && typeof this.fetchImpl === 'function';
  }

  _write() {
    this._checkWritable();
    if (!this.file) return;
    const dir = path.dirname(this.file);
    mkdirSync(dir, { recursive: true });
    const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(temp, this.file);
  }

  _trim() {
    this.data.entries.sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
    if (this.data.entries.length > this.maxEntries) {
      this.data.entries = this.data.entries.slice(this.data.entries.length - this.maxEntries);
    }
  }

  _findEntry(id) {
    return this.data.entries.find((entry) => entry.id === id) || null;
  }

  /**
   * Record or refine a reusable experience. Identical tasks within the same
   * scope and outcome update the existing entry and merge lessons/tags instead of creating
   * duplicate memories. Remote embedding runs asynchronously; local RAG is
   * available immediately.
   */
  record({
    scope,
    task,
    summary,
    lessons = [],
    tags = [],
    tools = [],
    outcome = null,
    status = null,
    directiveId = null,
    source = 'worker_report',
  } = {}) {
    this._checkWritable();
    const cleanTask = String(task || '').trim().slice(0, 500);
    const cleanSummary = String(summary || '').trim().slice(0, 2000);
    if (!cleanTask && !cleanSummary) return null;
    const normalizedScope = normalizeScope(scope);
    const taskText = cleanTask || cleanSummary.slice(0, 160);
    const dedupeKey = taskText.toLowerCase().replace(/\s+/g, ' ').trim();
    const at = now();
    const cleanOutcome = String(outcome || status || 'completed').trim().toLowerCase();
    const lessonList = normalizeList(lessons);
    const tagList = normalizeList(tags);
    const toolList = normalizeList(tools);

    let entry = this.data.entries.find((item) => (
      !item.performance && item.dedupeKey === dedupeKey
      && sameScope(item.scope, normalizedScope)
      && item.outcome === cleanOutcome
    ));
    const attempt = { at, summary: cleanSummary, outcome: cleanOutcome, lessons: lessonList, tags: tagList, tools: toolList, directiveId, source };
    if (entry) {
      if (directiveId != null && this.episodes.history(entry.id).some((row) =>
        row.directiveId === directiveId && row.summary === cleanSummary && row.source === source &&
        isDeepStrictEqual(row.tags, tagList) && isDeepStrictEqual(row.lessons, lessonList) && isDeepStrictEqual(row.tools, toolList))) {
        return { ok: true, action: 'remember_experience', entry: publicEntry(entry), duplicate: true };
      }
      entry.task = cleanTask || entry.task;
      entry.summary = cleanSummary || entry.summary;
      entry.lessons = mergeUnique(entry.lessons, lessonList);
      entry.tags = mergeUnique(entry.tags, tagList);
      entry.tools = mergeUnique(entry.tools, toolList);
      entry.outcome = cleanOutcome;
      entry.status = String(status || cleanOutcome);
      entry.updatedAt = at;
      entry.attempts = (Number(entry.attempts) || 1) + 1;
      if (directiveId != null) entry.directiveId = directiveId;
      else delete entry.directiveId;
      entry.source = source;
    } else {
      entry = {
        id: `exp-${randomUUID().slice(0, 10)}`,
        dedupeKey,
        scope: normalizedScope,
        task: taskText,
        summary: cleanSummary,
        lessons: lessonList,
        tags: tagList,
        tools: toolList,
        outcome: cleanOutcome,
        status: String(status || cleanOutcome),
        ...(directiveId !== null && directiveId !== undefined ? { directiveId } : {}),
        source,
        createdAt: at,
        updatedAt: at,
        attempts: 1,
        reuseCount: 0,
      };
      this.data.entries.push(entry);
    }

    this.episodes.append({ kind: 'report', scope: normalizedScope, task: taskText, experienceId: entry.id, ...attempt });

    // The searchable text changed; never keep a stale vector.
    delete entry.embedding;
    delete entry.embeddingModel;
    this._trim();
    this._write();
    const remote = this._remoteEnabled();
    if (remote) this._scheduleEmbedding(entry.id, entry.updatedAt);
    return {
      ok: true,
      action: 'remember_experience',
      entry: publicEntry(entry),
      embedding: remote ? 'pending' : 'local',
    };
  }

  // Only server-side execution hooks call this method. Neither manual memory
  // writes nor model-authored reports may set performance counters.
  learn(episode, { task, performance, summary, lessons }) {
    this._checkWritable();
    const previous = this._findEntry(episode.experienceId);
    const entry = {
      id: episode.experienceId, scope: episode.scope, task, summary, lessons, performance,
      source: 'execution', outcome: episode.outcome, attempts: performance.attempts,
      tools: [episode.tool], tags: [episode.target, episode.strategy],
      createdAt: previous?.createdAt || episode.at, updatedAt: episode.at, reuseCount: previous?.reuseCount || 0,
    };
    // Publish the new score only after its file is committed. The raw
    // episode can still be inspected if this secondary write fails.
    const old = this.data.entries;
    this.data.entries = [...old.filter((e) => e !== previous), entry];
    this._trim();
    try {
      this._write();
    } catch (error) {
      this.data.entries = old;
      throw error;
    }
  }

  _scheduleEmbedding(id, updatedAt) {
    const job = this._embedEntry(id, updatedAt)
      .catch((error) => {
        this.logger?.debug?.(`experience embedding failed (${id}): ${error?.message || error}`);
      })
      .finally(() => {
        this._pendingEmbeddings.delete(job);
      });
    this._pendingEmbeddings.add(job);
  }

  async _embedEntry(id, expectedUpdatedAt) {
    const entry = this._findEntry(id);
    if (!entry) return;
    const input = textOf(entry);
    const vectors = await this._embedTexts([input]);
    const vector = vectors?.[0] || null;
    if (!vector) return;
    const current = this._findEntry(id);
    if (!current || current.updatedAt !== expectedUpdatedAt || textOf(current) !== input) return;
    current.embedding = vector;
    current.embeddingModel = this.embeddingModel;
    this._write();
  }

  _endpointUrl() {
    const url = new URL(this.embeddingUrl);
    if (!/\/embeddings\/?$/i.test(url.pathname)) {
      if (/\/v1\/?$/i.test(url.pathname)) {
        url.pathname = `${url.pathname.replace(/\/?$/, '')}/embeddings`;
      }
    }
    return url.toString();
  }

  async _embedTexts(texts) {
    if (!this._remoteEnabled()) return null;
    if (!Array.isArray(texts) || !texts.length) return null;
    const response = await this.fetchImpl(this._endpointUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.embeddingApiKey ? { Authorization: `Bearer ${this.embeddingApiKey}` } : {}),
      },
      body: JSON.stringify({ model: this.embeddingModel, input: texts }),
      signal: AbortSignal.timeout(this.embeddingTimeoutMs),
    });
    if (!response.ok) throw new Error(`embedding HTTP ${response.status}`);
    const json = await response.json();
    let raw;
    if (Array.isArray(json?.data)) {
      raw = [...json.data].sort((a, b) => (Number(a?.index) || 0) - (Number(b?.index) || 0)).map((item) => item?.embedding);
    } else if (Array.isArray(json?.embeddings)) {
      raw = json.embeddings;
    } else if (Array.isArray(json?.embedding)) {
      raw = [json.embedding];
    } else {
      raw = [];
    }
    if (raw.length !== texts.length) throw new Error(`embedding response count mismatch (${raw.length} != ${texts.length})`);
    const vectors = raw.map(normalizeVector);
    if (vectors.some((vector) => !vector)) throw new Error('embedding response contained invalid vector');
    return vectors;
  }

  async _queryEmbedding(query) {
    if (!this._remoteEnabled() || !query) return null;
    const cached = this._queryEmbeddingCache.get(query);
    if (cached) return cached;
    try {
      const vectors = await this._embedTexts([query]);
      const vector = vectors?.[0] || null;
      if (vector) {
        this._queryEmbeddingCache.set(query, vector);
        if (this._queryEmbeddingCache.size > 200) {
          const oldest = this._queryEmbeddingCache.keys().next().value;
          if (oldest) this._queryEmbeddingCache.delete(oldest);
        }
      }
      return vector;
    } catch (error) {
      this.logger?.debug?.(`experience query embedding failed, using local RAG: ${error?.message || error}`);
      return null;
    }
  }

  async flush() {
    await Promise.allSettled([...this._pendingEmbeddings]);
  }

  async search({ scope, query, limit = 5, allScopes = false } = {}) {
    const normalizedScope = normalizeScope(scope);
    const q = String(query || '').trim();
    const queryTokens = [...tokenize(q)];
    let entries = this.data.entries.filter((entry) => (
      allScopes
      || sameScope(entry.scope, normalizedScope)
    ));
    if (!entries.length) return { ok: true, action: 'search_experiences', scope: normalizedScope, query: q, count: 0, experiences: [], retrieval: 'local_lexical' };

    const docs = entries.map((entry) => ({ entry, tokens: tokenize(textOf(entry)) }));
    const df = new Map();
    for (const token of queryTokens) {
      let count = 0;
      for (const doc of docs) if (doc.tokens.has(token)) count++;
      df.set(token, count);
    }
    const weights = new Map(queryTokens.map((token) => [
      token,
      Math.log(1 + (docs.length + 1) / ((df.get(token) || 0) + 1)),
    ]));
    const totalWeight = queryTokens.reduce((sum, token) => sum + (weights.get(token) || 0), 0);
    const qLower = q.toLowerCase();
    const queryVector = await this._queryEmbedding(q);
    let semanticUsed = false;

    const ranked = docs.map(({ entry, tokens }) => {
      let matched = 0;
      for (const token of queryTokens) {
        if (tokens.has(token)) matched += weights.get(token) || 0;
      }
      let lexical = totalWeight > 0 ? matched / totalWeight : 0;
      const haystack = textOf(entry).toLowerCase();
      if (qLower.length >= 2 && haystack.includes(qLower)) lexical = Math.min(1, lexical + 0.15);
      if (qLower && (entry.tags || []).some((tag) => qLower.includes(String(tag).toLowerCase()))) lexical = Math.min(1, lexical + 0.1);
      let semantic = 0;
      if (queryVector && entry.embeddingModel === this.embeddingModel && Array.isArray(entry.embedding) && entry.embedding.length === queryVector.length) {
        semantic = Math.max(0, cosine(queryVector, entry.embedding));
        semanticUsed = true;
      }
      let score = semanticUsed && semantic > 0
        ? lexical * 0.65 + semantic * 0.35
        : lexical;
      if (allScopes && !sameScope(entry.scope, normalizedScope)) score *= 0.9;
      return { entry, score, lexical, semantic };
    }).filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || String(b.entry.updatedAt || '').localeCompare(String(a.entry.updatedAt || '')));

    const max = Math.max(1, Math.min(50, Number(limit) || 5));
    const top = ranked.slice(0, max);
    if (top.length && !this.storageError && !this.episodes.readError) {
      for (const item of top) {
        item.entry.reuseCount = (Number(item.entry.reuseCount) || 0) + 1;
      }
      this._write();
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
        score: Math.round(item.score * 1000) / 1000,
        lexicalScore: Math.round(item.lexical * 1000) / 1000,
        semanticScore: Math.round(item.semantic * 1000) / 1000,
      })),
    };
  }

  list({ scope = null, limit = 20, allScopes = false } = {}) {
    let entries = this.data.entries;
    const normalizedScope = scope ? normalizeScope(scope) : null;
    if (!allScopes && normalizedScope) {
      entries = entries.filter((entry) => sameScope(entry.scope, normalizedScope));
    }
    entries = [...entries].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    const max = Math.max(1, Math.min(200, Number(limit) || 20));
    return {
      ok: true,
      action: 'experiences',
      count: Math.min(entries.length, max),
      total: entries.length,
      experiences: entries.slice(0, max).map((entry) => ({
        ...publicEntry(entry), history: this.episodes.history(entry.id),
      })),
    };
  }

  forget({ id, scope } = {}) {
    if (typeof id !== 'string' || !id.trim()) throw new AgentError(CODES.INVALID_ARGS, 'forget_experience requires a non-empty id');
    return this._remove((entry) => entry.id === id.trim() && (!scope || sameScope(entry.scope, scope)), 'forget_experience');
  }

  _remove(matches, action) {
    this._checkWritable();
    const before = this.data.entries.length;
    this.data.entries = this.data.entries.filter((entry) => !matches(entry));
    const removed = before - this.data.entries.length;
    if (removed) this._write();
    return { ok: removed > 0, action, removed };
  }

  searchResult(result, scope) {
    const experiences = result.hits.map((hit) => {
      const entry = this._findEntry(hit.id);
      if (!entry) return null;
      entry.reuseCount = (entry.reuseCount || 0) + 1;
      const compact = publicEntry(entry);
      return { ...compact, score: hit.score, lexicalScore: hit.lexicalScore, semanticScore: hit.vectorScore };
    }).filter(Boolean);
    if (experiences.length && !this.storageError && !this.episodes.readError) this._write();
    return { ok: true, action: 'search_experiences', scope, query: result.query, retrieval: result.mode,
      experiences, count: experiences.length };
  }

  summary(scope = null) {
    const entries = scope ? this.data.entries.filter((entry) => sameScope(entry.scope, scope)) : this.data.entries;
    const embedded = entries.filter((entry) => Array.isArray(entry.embedding) && entry.embedding.length).length;
    return {
      file: this.file,
      version: this.data.version,
      ...(this.storageError || this.episodes.readError ? { readOnly: true } : {}),
      entries: entries.length,
      embedded,
      embedding: {
        mode: this.embeddingMode,
        remote: this._remoteEnabled(),
        model: this._remoteEnabled() ? this.embeddingModel : null,
        urlConfigured: Boolean(this.embeddingUrl),
        pending: this._pendingEmbeddings.size,
      },
    };
  }

  async handle(args = {}, scope = {}) {
    const action = String(args.action || 'search_experiences').trim().toLowerCase();
    if (['remember_experience', 'experience_remember', 'experience', 'record'].includes(action)) {
      const recorded = this.record({
        scope,
        task: args.task || args.goal || args.query,
        summary: args.summary || args.note || args.text,
        lessons: args.lessons || args.lesson || args.data?.lessons,
        tags: args.tags || args.data?.tags,
        tools: args.tools || args.data?.tools,
        outcome: args.outcome || args.status || 'completed',
        status: args.status || args.outcome || 'completed',
        directiveId: args.directiveId ?? null,
        source: 'manual',
      });
      if (!recorded) throw new Error('remember_experience requires task or summary');
      return recorded;
    }
    if (['search_experiences', 'experience_search', 'search_experience', 'rag_search'].includes(action)) {
      return await this.search({
        scope,
        query: args.query || args.text || args.task || '',
        limit: args.limit ?? 5,
        allScopes: args.allScopes === true,
      });
    }
    if (['experiences', 'experience_list', 'list_experiences', 'recent_experiences'].includes(action)) {
      return this.list({ scope, limit: args.limit ?? 20, allScopes: args.allScopes === true });
    }
    if (['forget_experience', 'experience_forget', 'delete_experience'].includes(action)) {
      return this.forget({ id: args.id, scope });
    }
    if (action === 'clear_experiences') {
      if (!scope?.serverKey || !scope.dimension || args.confirm !== true || args.allScopes) {
        throw new AgentError(CODES.INVALID_ARGS, 'clear_experiences requires confirm=true and a single current scope');
      }
      return { ...this._remove((entry) => sameScope(entry.scope, scope), action), scope };
    }
    if (['experience_stats', 'experience_summary', 'rag_status'].includes(action)) {
      return { ok: true, action: 'experience_stats', ...this.summary(args.allScopes === true ? null : scope) };
    }
    throw new Error(`Unknown experience action "${args.action}"`);
  }
}
