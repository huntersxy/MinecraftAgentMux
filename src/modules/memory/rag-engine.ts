/**
 * Hybrid RAG Engine (`RagEngine`) for the unified MemoryHub.
 *
 * Combines:
 *   1. Local BM25 lexical retrieval (ASCII identifier/word tokens + CJK unigrams
 *      & bigrams + short-run phrases) — always works offline with zero latency.
 *   2. Optional OpenAI-compatible dense vector embeddings (cosine similarity)
 *      with a persistent vector cache (SQLite `rag_vectors`) and
 *      graceful fallback to local BM25 whenever remote is unconfigured or fails.
 *   3. Reciprocal Rank Fusion (RRF) + scope, spatial proximity, and recency
 *      boosts so multi-domain Minecraft memories rank naturally together.
 */
import type {
  ClockPort,
  EnvPort,
  HashPort,
  HttpClientPort,
  IdPort,
  LoggerPort,
} from '../../ports/platform.ts';
import { embeddingConfig, type EmbeddingOptions } from './embedding-config.ts';
import type { MemoryRepository } from './repository.ts';
import { matchesScopeFamily, sameScope, type MemoryScopeMatchMode } from './scope.ts';
import type { JsonRecord, MemoryScope, RagVectorRecord, Vec3 } from './types.ts';
import { asArray, cloneValue, errorMessage, isRecord, pickText, toText } from './deps.ts';

const CJK_RE = /[\u3400-\u9fff]+/g;
const ASCII_TOKEN_RE = /[a-z0-9]+(?:[_:-][a-z0-9]+)*/g;
const ASCII_SUBTOKEN_RE = /[a-z0-9]{2,}/g;

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const RRF_K = 60;
const VEC_MIN_SCORE = 0.15;

function createGate(): { readonly promise: Promise<void>; release(): void } {
  let release: () => void = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release: (): void => { release(); } };
}

export interface MemoryDocument extends JsonRecord {
  docId: string;
  domain: string;
  id: string;
  text: string;
  /** Bounded, explicit identifiers/names/aliases for local lexical ranking only. */
  lexicalTitle?: string;
  scope: MemoryScope;
  summary: string;
  data: unknown;
  textHash?: string;
  embedding?: readonly number[] | null;
  pos?: Vec3 | null;
  updatedAt?: string | null;
}

export interface RagHit extends JsonRecord {
  docId: string;
  domain: string;
  id: string;
  scope: MemoryScope;
  pos: Vec3 | null;
  distance: number | null;
  summary: string;
  score: number;
  lexicalScore: number;
  vectorScore: number;
  /** Weighted fraction of distinct meaningful local query terms literally matched; not probability. */
  lexicalCoverage?: number;
  matchedTerms?: readonly string[];
  updatedAt: string | null;
  data: unknown;
}

export interface RagSearchOptions {
  query?: unknown;
  scope?: Partial<MemoryScope> | null;
  allScopes?: boolean;
  position?: Partial<Vec3> | null;
  limit?: number | undefined;
  minScore?: number | undefined;
  useRemote?: boolean | undefined;
  scopeMode?: MemoryScopeMatchMode;
}

export interface RagSearchResponse extends JsonRecord {
  mode: 'hybrid' | 'local_bm25' | 'recent' | 'local';
  totalCandidates: number;
  hits: RagHit[];
}

export interface IndexDocumentsResult extends JsonRecord {
  indexed: number;
  pending?: number;
  total: number;
  mode: 'local' | 'hybrid';
}

export interface RagEngineOptions {
  hashes: HashPort;
  env: EnvPort;
  http: HttpClientPort;
  ids: IdPort;
  clock: ClockPort;
  logger?: LoggerPort;
  embedding?: EmbeddingOptions;
  maxVectors?: number;
}

export interface RagStatsResult extends JsonRecord {
  mode: 'hybrid' | 'local_bm25';
  remoteConfigured: boolean;
  embeddingModel: string | null;
  cachedVectors: number;
  source: 'sqlite';
  pendingJobs: number;
}

export type HashTextFn = (text: unknown) => string;

export function hashText(text: unknown, hashes: HashPort): string {
  const raw = text === null || text === undefined || text === false || text === 0 || text === '' ? '' : toText(text);
  return hashes.sha1Hex(raw).slice(0, 16);
}

export function createHashText(hashes: HashPort): HashTextFn {
  return (text: unknown): string => hashText(text, hashes);
}

export function tokenizeForRag(text: unknown): string[] {
  const tokens: string[] = [];
  const raw = (text === null || text === undefined || text === false || text === 0 || text === '' ? '' : toText(text))
    .toLowerCase();
  if (!raw.trim()) return tokens;

  for (const match of raw.matchAll(ASCII_TOKEN_RE)) {
    const full = match[0];
    if (full.length >= 2) tokens.push(full);
    if (full.includes('_') || full.includes(':') || full.includes('-')) {
      for (const sub of full.matchAll(ASCII_SUBTOKEN_RE)) {
        if (sub[0] !== full) tokens.push(sub[0]);
      }
    }
  }

  for (const run of raw.match(CJK_RE) ?? []) {
    if (run.length === 1) {
      tokens.push(run);
    } else {
      if (run.length <= 6) tokens.push(run);
      for (let i = 0; i < run.length; i++) {
        const ch = run[i];
        if (ch !== undefined) tokens.push(ch);
        if (i + 1 < run.length) tokens.push(run.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

// Short function-word sets are linguistic filtering, not a translation or game alias table.
const LOCAL_ASCII_FUNCTION_WORDS = new Set([
  'a', 'an', 'the', 'to', 'from', 'of', 'for', 'in', 'on', 'at', 'is', 'be',
  'with', 'and', 'or', 'what', 'which', 'how', 'can', 'do', 'i', 'my', 'it',
  'where', 'that', 'this',
]);
const LOCAL_CJK_FUNCTION_WORDS = new Set([
  '的', '了', '从', '在', '到', '和', '与', '或', '我', '你', '这', '那',
  '如何', '怎么', '什么', '哪个', '哪里', '这个', '那个', '可以',
]);
const CJK_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });
const LOCAL_MAX_TERMS = 96;

/** Distinct query concepts; overlapping bigrams and character tokens do not inflate coverage. */
interface LocalQueryTerm {
  readonly value: string;
  readonly cjk: boolean;
  readonly weight: number;
}

function meaningfulLocalTerms(query: string): LocalQueryTerm[] {
  const raw = query.toLowerCase();
  const ascii = [...raw.matchAll(ASCII_TOKEN_RE)].map((match) => match[0]);
  const cjk = (raw.match(CJK_RE) ?? []).flatMap((run) =>
    [...CJK_SEGMENTER.segment(run)]
      .filter((part) => part.isWordLike === true)
      .map((part) => part.segment));
  const meaningfulAscii = ascii.filter((term) => !LOCAL_ASCII_FUNCTION_WORDS.has(term));
  const meaningfulCjk = cjk.filter((term) => !LOCAL_CJK_FUNCTION_WORDS.has(term));
  const hasCjkPhrase = meaningfulCjk.some((term) => term.length >= 2);
  // A single-character target (水, 煤, etc.) remains searchable. In a natural
  // sentence with real phrases, a non-function single character contributes
  // weak evidence rather than being discarded or counted as a whole phrase.
  const terms = [...meaningfulAscii, ...meaningfulCjk];
  return [...new Set(terms.length ? terms : [...ascii, ...cjk])]
    .slice(0, LOCAL_MAX_TERMS)
    .map((value) => {
      const cjkTerm = isCjkTerm(value);
      return { value, cjk: cjkTerm, weight: hasCjkPhrase && cjkTerm && value.length === 1 ? 0.5 : 1 };
    });
}

function isCjkTerm(term: string): boolean {
  return /^[\u3400-\u9fff]+$/.test(term);
}

/** Identifiers can match at namespace/underscore/hyphen boundaries, never inside a word. */
function hasBoundedAsciiTerm(normalized: string, term: string): boolean {
  const isWordCharacter = (ch: string | undefined): boolean => ch !== undefined && /^[a-z0-9]$/.test(ch);
  let start = 0;
  while (start <= normalized.length - term.length) {
    const idx = normalized.indexOf(term, start);
    if (idx === -1) return false;
    if (!isWordCharacter(normalized[idx - 1]) && !isWordCharacter(normalized[idx + term.length])) return true;
    start = idx + 1;
  }
  return false;
}

interface LocalQueryEvidence {
  readonly coverage: number;
  readonly matchedTerms: readonly string[];
  readonly titleCoverage: number;
}

function localQueryEvidence(doc: MemoryDocument, terms: readonly LocalQueryTerm[]): LocalQueryEvidence {
  if (terms.length === 0) return { coverage: 0, matchedTerms: [], titleCoverage: 0 };
  const normalizedText = doc.text.toLowerCase();
  const title = doc.lexicalTitle?.toLowerCase() ?? '';
  const matches = (source: string, term: LocalQueryTerm): boolean => term.cjk
    ? source.includes(term.value)
    : hasBoundedAsciiTerm(source, term.value);
  let matchedWeight = 0;
  let titleWeight = 0;
  let totalWeight = 0;
  const matchedTerms: string[] = [];
  for (const term of terms) {
    totalWeight += term.weight;
    const titleMatch = matches(title, term);
    if (titleMatch) titleWeight += term.weight;
    if (titleMatch || matches(normalizedText, term)) {
      matchedWeight += term.weight;
      matchedTerms.push(term.value);
    }
  }
  return {
    coverage: matchedWeight / totalWeight,
    matchedTerms,
    titleCoverage: titleWeight / totalWeight,
  };
}

export function normalizeVector(vector: unknown): number[] | null {
  const list = asArray(vector);
  if (!list.length) return null;
  const nums: number[] = [];
  for (const item of list) {
    if (typeof item !== 'number' && typeof item !== 'string') return null;
    const n = Number(item);
    if (!Number.isFinite(n)) return null;
    nums.push(n);
  }
  let norm = 0;
  for (const n of nums) norm += n * n;
  norm = Math.sqrt(norm);
  if (!Number.isFinite(norm) || norm <= 0) return null;
  return nums.map((n) => Math.round((n / norm) * 1e6) / 1e6);
}

export function cosineSimilarity(a: unknown, b: unknown): number {
  const left = asArray(a);
  const right = asArray(b);
  if (!left.length || left.length !== right.length) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let i = 0; i < left.length; i++) {
    const x = Number(left[i]);
    const y = Number(right[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    leftNorm += x * x;
    rightNorm += y * y;
  }
  if (leftNorm <= 0 || rightNorm <= 0) return 0;
  const similarity = dot / Math.sqrt(leftNorm * rightNorm);
  if (!Number.isFinite(similarity)) return 0;
  return Math.max(-1, Math.min(1, similarity));
}

interface CachedVector {
  hash: string;
  vector: number[];
  updatedAt: string | null;
}

interface PendingDocument {
  docId: string;
  hash: string;
  text: string;
}

export class RagEngine {
  readonly embeddingMode: string;
  readonly embeddingUrl: string;
  readonly embeddingModel: string;
  readonly embeddingApiKey: string;
  readonly embeddingTimeoutMs: number;
  readonly maxVectors: number;

  private readonly repository: MemoryRepository;
  private readonly hashes: HashPort;
  private readonly http: HttpClientPort;
  private readonly clock: ClockPort;
  private readonly logger: LoggerPort | null;
  private readonly _queryCache = new Map<string, number[]>();
  private readonly _queryInflight = new Map<string, Promise<number[] | null>>();
  private readonly _pendingJobs = new Set<Promise<void>>();
  private readonly _vectors = new Map<string, CachedVector>();
  private _indexChain: Promise<void> = Promise.resolve();

  constructor(repository: MemoryRepository, options: RagEngineOptions) {
    this.repository = repository;
    this.hashes = options.hashes;
    this.http = options.http;
    this.clock = options.clock;
    this.logger = options.logger ?? null;
    this.maxVectors = Math.max(100, Number(options.maxVectors) || 2000);
    const settings = embeddingConfig(options.embedding ?? {}, options.env);
    this.embeddingMode = settings.mode;
    this.embeddingUrl = settings.url;
    this.embeddingModel = settings.model;
    this.embeddingApiKey = settings.apiKey;
    this.embeddingTimeoutMs = settings.timeoutMs;
  }

  async init(): Promise<void> {
    this._vectors.clear();
    this._queryCache.clear();
    this._queryInflight.clear();
    const rows = await this.repository.loadVectors(this.embeddingModel);
    for (const row of rows) {
      if (!row.hash || !Array.isArray(row.vector) || !row.vector.length) continue;
      this._vectors.set(row.docId, {
        hash: row.hash,
        vector: [...row.vector],
        updatedAt: row.updatedAt ?? null,
      });
    }
    if (this._vectors.size > this.maxVectors) {
      this.trimLocalVectors();
      await this.repository.trimVectors(this.embeddingModel, this.maxVectors);
    }
  }

  remoteEnabled(): boolean {
    return !['local', 'off', 'none', 'disabled'].includes(this.embeddingMode)
      && Boolean(this.embeddingUrl);
  }

  private _endpointUrl(): string {
    const raw = this.embeddingUrl.replace(/\/+$/, '');
    if (/\/embeddings$/i.test(raw)) return raw;
    if (/\/v1$/i.test(raw)) return `${raw}/embeddings`;
    return `${raw}/v1/embeddings`;
  }

  private trimLocalVectors(): void {
    if (this._vectors.size <= this.maxVectors) return;
    const sorted = [...this._vectors.entries()]
      .sort((a, b) => (a[1].updatedAt ?? '').localeCompare(b[1].updatedAt ?? ''));
    for (const [key] of sorted.slice(0, this._vectors.size - this.maxVectors)) {
      this._vectors.delete(key);
    }
  }

  async embedTexts(texts: readonly string[]): Promise<(number[] | null)[] | null> {
    if (!this.remoteEnabled() || !texts.length) return null;
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.embeddingApiKey) headers['Authorization'] = `Bearer ${this.embeddingApiKey}`;
      const response = await this.http.fetch(this._endpointUrl(), {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: this.embeddingModel, input: texts }),
        timeoutMs: this.embeddingTimeoutMs,
      });
      if (!response.ok) {
        this.logger?.debug(`rag embedding request failed: HTTP ${String(response.status)}`);
        return null;
      }
      const body = await response.json();
      const rows = asArray(isRecord(body) ? body['data'] : undefined);
      if (rows.length !== texts.length) {
        this.logger?.debug(
          `rag embedding response count mismatch: received ${String(rows.length)}, expected ${String(texts.length)}`,
        );
        return null;
      }
      const indexed = rows.map((row, position) => ({
        position,
        row,
        index: isRecord(row) ? Number(row['index'] ?? position) : position,
      }));
      indexed.sort((a, b) => (Number.isFinite(a.index) ? a.index : a.position)
        - (Number.isFinite(b.index) ? b.index : b.position));
      return indexed.map((item) => normalizeVector(isRecord(item.row) ? item.row['embedding'] : null));
    } catch (error) {
      this.logger?.debug(`rag embedding failed: ${errorMessage(error)}`);
      return null;
    }
  }

  async embedQuery(query: unknown): Promise<number[] | null> {
    if (!this.remoteEnabled()) return null;
    const text = (query === null || query === undefined ? '' : toText(query)).trim();
    if (!text) return null;
    const key = `${this.embeddingModel}:${text.toLowerCase()}`;
    const cached = this._queryCache.get(key);
    if (cached) return cached;
    const inflight = this._queryInflight.get(key);
    if (inflight) return await inflight;
    const request = (async (): Promise<number[] | null> => {
      const vectors = await this.embedTexts([text]);
      const vector = vectors?.[0] ?? null;
      if (vector) {
        this._queryCache.set(key, vector);
        if (this._queryCache.size > 128) {
          const first = this._queryCache.keys().next().value;
          if (first !== undefined) this._queryCache.delete(first);
        }
      }
      return vector;
    })();
    this._queryInflight.set(key, request);
    try {
      return await request;
    } finally {
      this._queryInflight.delete(key);
    }
  }

  getCachedVector(docId: string, textHash: string): number[] | null {
    const hit = this._vectors.get(docId);
    if (!hit) return null;
    if (hit.hash !== textHash) return null;
    return hit.vector;
  }

  /**
   * Ensure remote embeddings exist for the given documents (batching missing
   * or changed hashes). Safe no-op when remote embeddings are disabled.
   */
  async indexDocuments(
    docs: readonly MemoryDocument[],
    options: { background?: boolean } = {},
  ): Promise<IndexDocumentsResult> {
    if (!this.remoteEnabled() || !docs.length) {
      return { indexed: 0, total: docs.length, mode: 'local' };
    }
    const missingCount = this.#missingDocuments(docs).length;
    if (missingCount === 0) return { indexed: 0, total: docs.length, mode: 'hybrid' };
    if (options.background === true) {
      const job: Promise<void> = this.#runIndex(docs, docs.length)
        .then(() => undefined)
        .catch((error: unknown) => {
          this.logger?.debug(`rag background index failed: ${errorMessage(error)}`);
        })
        .finally(() => {
          this._pendingJobs.delete(job);
        });
      this._pendingJobs.add(job);
      return { indexed: 0, pending: missingCount, total: docs.length, mode: 'hybrid' };
    }
    return await this.#runIndex(docs, docs.length);
  }

  #missingDocuments(docs: readonly MemoryDocument[]): PendingDocument[] {
    const missing: PendingDocument[] = [];
    for (const doc of docs) {
      if (!doc.docId || !doc.text || (doc.embedding && doc.embedding.length > 0)) continue;
      const h = pickText(doc.textHash, hashText(doc.text, this.hashes));
      const cached = this._vectors.get(doc.docId);
      if (cached?.hash === h) continue;
      missing.push({ docId: doc.docId, hash: h, text: doc.text.slice(0, 2000) });
    }
    return missing;
  }

  async #withIndexLock<TResult>(task: () => Promise<TResult>): Promise<TResult> {
    const previous = this._indexChain;
    const gate = createGate();
    this._indexChain = gate.promise;
    await previous;
    try {
      return await task();
    } finally {
      gate.release();
    }
  }

  async #runIndex(docs: readonly MemoryDocument[], total: number): Promise<IndexDocumentsResult> {
    // Re-check missing documents only after acquiring the lock so concurrent
    // searches/background jobs never embed or overwrite the same document twice.
    return await this.#withIndexLock(async (): Promise<IndexDocumentsResult> => {
      const missing = this.#missingDocuments(docs);
      let indexed = 0;
      const batchSize = 32;
      for (let i = 0; i < missing.length; i += batchSize) {
        const batch = missing.slice(i, i + batchSize);
        const vectors = await this.embedTexts(batch.map((item) => item.text));
        if (!vectors) break;
        const at = this.clock.nowIso();
        const records: RagVectorRecord[] = [];
        for (let j = 0; j < batch.length; j++) {
          const item = batch[j];
          const vector = vectors[j];
          if (!item || !vector) continue;
          this._vectors.set(item.docId, { hash: item.hash, vector, updatedAt: at });
          records.push({
            docId: item.docId,
            hash: item.hash,
            vector,
            model: this.embeddingModel,
            updatedAt: at,
          });
          indexed++;
        }
        if (records.length) await this.repository.saveVectors(this.embeddingModel, records);
      }
      if (indexed > 0) {
        this.trimLocalVectors();
        await this.repository.trimVectors(this.embeddingModel, this.maxVectors);
      }
      return { indexed, total, mode: 'hybrid' };
    });
  }

  async flushPending(): Promise<void> {
    while (this._pendingJobs.size) {
      await Promise.allSettled([...this._pendingJobs]);
    }
  }

  /**
   * Hybrid BM25 + Cosine Vector + RRF + Scope/Spatial/Recency retrieval over
   * arbitrary normalized memory documents:
   *   { docId, domain, id, text, scope, pos?, updatedAt?, priority?, summary, data }
   */
  async search(docs: readonly MemoryDocument[], options: RagSearchOptions = {}): Promise<RagSearchResponse> {
    const cleanQuery = (options.query === null || options.query === undefined || options.query === ''
      ? '' : toText(options.query)).trim();
    const maxResults = Math.max(1, Math.min(100, Number(options.limit) || 10));
    const scope = options.scope ?? null;
    const allScopes = options.allScopes === true;
    const position = options.position ?? null;
    const minScore = options.minScore ?? 0.05;
    const scopeMode = options.scopeMode ?? 'exact';
    const filtered = allScopes || !scope
      ? docs
      : docs.filter((doc) => matchesScopeFamily(doc.scope, scope, scopeMode));

    if (!filtered.length) {
      return { mode: this.remoteEnabled() ? 'hybrid' : 'local', totalCandidates: 0, hits: [] };
    }

    const rawPosX = position ? Number(position.x) : NaN;
    const rawPosY = position ? Number(position.y) : NaN;
    const rawPosZ = position ? Number(position.z) : NaN;
    const hasPosition = Number.isFinite(rawPosX) && Number.isFinite(rawPosY) && Number.isFinite(rawPosZ);
    const posX = hasPosition ? rawPosX : NaN;
    const posY = hasPosition ? rawPosY : NaN;
    const posZ = hasPosition ? rawPosZ : NaN;

    // No query -> return most recent entries, with optional spatial distance.
    if (!cleanQuery) {
      const ranked: RagHit[] = filtered.map((doc) => {
        const dist = hasPosition && doc.pos && (!scope || matchesScopeFamily(doc.scope, scope, scopeMode))
          ? Math.round(Math.hypot(
            doc.pos.x - posX,
            doc.pos.y - posY,
            doc.pos.z - posZ,
          ) * 10) / 10
          : null;
        return {
          docId: doc.docId,
          id: doc.id,
          domain: doc.domain,
          scope: doc.scope,
          pos: doc.pos ?? null,
          summary: doc.summary,
          updatedAt: doc.updatedAt ?? null,
          data: doc.data,
          distance: dist,
          score: 1,
          lexicalScore: 0,
          vectorScore: 0,
        };
      });
      ranked.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
      return { mode: 'recent', totalCandidates: filtered.length, hits: ranked.slice(0, maxResults) };
    }

    // 1) BM25 lexical scoring
    const queryTokens = [...new Set(tokenizeForRag(cleanQuery))];
    const docTokensList = filtered.map((doc) => tokenizeForRag(doc.text));
    const N = filtered.length;
    const df = new Map<string, number>();
    let totalLen = 0;
    interface TermFreq {
      tf: Map<string, number>;
      len: number;
    }
    const tfList: TermFreq[] = docTokensList.map((tokens) => {
      totalLen += tokens.length;
      const tf = new Map<string, number>();
      for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
      for (const token of tf.keys()) df.set(token, (df.get(token) ?? 0) + 1);
      return { tf, len: tokens.length };
    });
    const avgLen = Math.max(1, totalLen / Math.max(1, N));
    const qLower = cleanQuery.toLowerCase();

    // 2) Optional dense vector cosine scoring
    let queryVec: number[] | null = null;
    let usedRemote = false;
    if (options.useRemote !== false && this.remoteEnabled()) {
      if (filtered.length <= 64) {
        await this.indexDocuments(filtered, { background: false });
      } else {
        void this.indexDocuments(filtered, { background: true });
      }
      // Only pay for a query embedding when at least one candidate vector is
      // actually available; otherwise the search is purely lexical anyway.
      const hasVectors = filtered.some((doc) => {
        if (doc.embedding && doc.embedding.length > 0) return true;
        const h = pickText(doc.textHash, hashText(doc.text, this.hashes));
        return this.getCachedVector(doc.docId, h) !== null;
      });
      queryVec = hasVectors ? await this.embedQuery(cleanQuery) : null;
      if (queryVec) usedRemote = true;
    }

    const vectorScores = filtered.map((doc) => {
      if (!queryVec) return 0;
      const h = pickText(doc.textHash, hashText(doc.text, this.hashes));
      const vec = doc.embedding ?? this.getCachedVector(doc.docId, h);
      if (!vec) return 0;
      const similarity = cosineSimilarity(queryVec, vec);
      return Number.isFinite(similarity) ? Math.max(0, Math.min(1, similarity)) : 0;
    });

    const localTerms = usedRemote ? [] : meaningfulLocalTerms(cleanQuery);
    const localEvidence = usedRemote ? [] : filtered.map((doc) => localQueryEvidence(doc, localTerms));
    const hasMultiCjkTerm = localTerms.some((term) => term.cjk && term.value.length >= 2);
    // Keep all original hybrid BM25 tokens. Offline, character tokens may
    // assist ranking but cannot create meaningful evidence on their own.
    const lexicalScores = filtered.map((doc, idx) => {
      const entry = tfList[idx] ?? { tf: new Map<string, number>(), len: 0 };
      let score = 0;
      for (const qt of queryTokens) {
        const freq = entry.tf.get(qt) ?? 0;
        if (!freq) continue;
        const docFreq = df.get(qt) ?? 0;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        const num = freq * (BM25_K1 + 1);
        const denom = freq + BM25_K1 * (1 - BM25_B + BM25_B * (entry.len / avgLen));
        const weakLocalToken = (hasMultiCjkTerm && isCjkTerm(qt) && qt.length === 1)
          || LOCAL_ASCII_FUNCTION_WORDS.has(qt) || LOCAL_CJK_FUNCTION_WORDS.has(qt);
        const tokenWeight = !usedRemote && weakLocalToken ? 0.1 : 1;
        score += idf * (num / denom) * tokenWeight;
      }
      if (qLower.length >= 2 && doc.text.toLowerCase().includes(qLower)) {
        score += 1.5;
      }
      if (!usedRemote) {
        const evidence = localEvidence[idx];
        // Exact title/alias matches are bounded boosts, never enough to
        // make a weak, unrelated hit look like a strong full-query match.
        if (evidence === undefined || evidence.coverage === 0) return 0;
        // A meaningful single-character/short ID query may not have had an
        // indexed BM25 token; literal bounded evidence is sufficient.
        if (score <= 0) score = 0.5 * evidence.coverage;
        score += 0.5 * evidence.titleCoverage;
      }
      return score;
    });

    const maxLex = Math.max(0.0001, ...lexicalScores);
    const normLex = lexicalScores.map((score) => (score > 0 ? Math.min(1, score / maxLex) : 0));

    // 3) Rank-based Reciprocal Rank Fusion (RRF) + blended score
    const lexOrder = filtered
      .map((_, i) => i)
      .filter((i) => (lexicalScores[i] ?? 0) > 0)
      .sort((a, b) => (lexicalScores[b] ?? 0) - (lexicalScores[a] ?? 0));
    const vecOrder = usedRemote
      ? filtered
        .map((_, i) => i)
        .filter((i) => (vectorScores[i] ?? 0) >= VEC_MIN_SCORE)
        .sort((a, b) => (vectorScores[b] ?? 0) - (vectorScores[a] ?? 0))
      : [];

    const lexRank = new Map(lexOrder.map((idx, rank) => [idx, rank + 1]));
    const vecRank = new Map(vecOrder.map((idx, rank) => [idx, rank + 1]));
    const maxRrf = 2 / (RRF_K + 1);

    const nowMs = this.clock.nowMs();
    const hits: RagHit[] = [];
    for (let i = 0; i < filtered.length; i++) {
      const doc = filtered[i];
      if (!doc) continue;
      const lex = normLex[i] ?? 0;
      const vec = vectorScores[i] ?? 0;
      if (lex <= 0 && vec < VEC_MIN_SCORE) continue;

      let rrf = 0;
      const lexPosition = lexRank.get(i);
      if (lexPosition !== undefined) rrf += 1 / (RRF_K + lexPosition);
      const vecPosition = vecRank.get(i);
      if (vecPosition !== undefined) rrf += 1 / (RRF_K + vecPosition);
      const rawBlend = usedRemote && vec > 0 ? (0.45 * lex + 0.55 * vec) : lex;
      const rrfNorm = maxRrf > 0 ? Math.min(1, rrf / maxRrf) : 0;
      let score = rawBlend * 0.8 + rrfNorm * 0.2;
      const evidence = localEvidence[i];
      // Local BM25 scores are normalized against the best candidate, not
      // against an absolute relevance target. Penalize incomplete literal
      // evidence even for the relative top-ranked document.
      if (!usedRemote && evidence !== undefined) score *= evidence.coverage ** 2;

      if (allScopes && scope && sameScope(doc.scope, scope)) score *= 1.15;

      let dist: number | null = null;
      if (hasPosition && doc.pos && (!scope || matchesScopeFamily(doc.scope, scope, scopeMode))
        && Number.isFinite(doc.pos.x) && Number.isFinite(doc.pos.z)) {
        dist = Math.round(Math.hypot(
          doc.pos.x - posX,
          doc.pos.y - posY,
          doc.pos.z - posZ,
        ) * 10) / 10;
        if (dist <= 32) score *= 1.12;
        else if (dist <= 96) score *= 1.05;
      }

      const updatedMs = Date.parse(doc.updatedAt ?? '');
      if (Number.isFinite(updatedMs) && nowMs - updatedMs < 24 * 60 * 60 * 1000) {
        score *= 1.04;
      }

      if (score < minScore) continue;
      hits.push({
        docId: doc.docId,
        domain: doc.domain,
        id: doc.id,
        scope: doc.scope,
        pos: doc.pos ?? null,
        distance: dist,
        summary: doc.summary,
        score: Math.round(score * 1000) / 1000,
        lexicalScore: Math.round(lex * 1000) / 1000,
        vectorScore: Math.round(vec * 1000) / 1000,
        ...(!usedRemote && evidence !== undefined
          ? { lexicalCoverage: Math.round(evidence.coverage * 1000) / 1000, matchedTerms: evidence.matchedTerms }
          : {}),
        updatedAt: doc.updatedAt ?? null,
        data: doc.data,
      });
    }

    hits.sort((a, b) => b.score - a.score
      || (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    return {
      mode: usedRemote ? 'hybrid' : 'local_bm25',
      totalCandidates: filtered.length,
      hits: cloneValue(hits.slice(0, maxResults)),
    };
  }

  stats(): RagStatsResult {
    const remote = this.remoteEnabled();
    return {
      mode: remote ? 'hybrid' : 'local_bm25',
      remoteConfigured: remote,
      embeddingModel: remote ? this.embeddingModel : null,
      cachedVectors: this._vectors.size,
      source: 'sqlite',
      pendingJobs: this._pendingJobs.size,
    };
  }
}
