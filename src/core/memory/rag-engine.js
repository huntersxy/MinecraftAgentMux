/**
 * Hybrid RAG Engine (`RagEngine`) for the unified MinecraftAgentMux MemoryHub.
 *
 * Combines:
 *   1. Local BM25 lexical retrieval (ASCII identifier/word tokens + CJK unigrams
 *      & bigrams + short-run phrases) — always works offline with zero latency.
 *   2. Optional OpenAI-compatible dense vector embeddings (cosine similarity)
 *      with persistent hash-keyed vector cache (`memory-rag-index.json`) and
 *      graceful fallback to local BM25 whenever remote is unconfigured or fails.
 *   3. Reciprocal Rank Fusion (RRF) + scope, spatial proximity, and recency
 *      boosts so multi-domain Minecraft memories rank naturally together.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const CJK_RE = /[\u3400-\u9fff]+/g;
const ASCII_TOKEN_RE = /[a-z0-9]+(?:[_:-][a-z0-9]+)*/g;
const ASCII_SUBTOKEN_RE = /[a-z0-9]{2,}/g;

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const RRF_K = 60;

export function tokenizeForRag(text) {
  const tokens = [];
  const raw = String(text || '').toLowerCase();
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

  for (const run of raw.match(CJK_RE) || []) {
    if (run.length === 1) {
      tokens.push(run);
    } else {
      if (run.length <= 6) tokens.push(run);
      for (let i = 0; i < run.length; i++) {
        tokens.push(run[i]);
        if (i + 1 < run.length) tokens.push(run.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

export function hashText(text) {
  return createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16);
}

export function normalizeVector(vector) {
  if (!Array.isArray(vector) || !vector.length) return null;
  const nums = vector.map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  let norm = 0;
  for (const n of nums) norm += n * n;
  norm = Math.sqrt(norm);
  if (!norm) return null;
  return nums.map((n) => Math.round((n / norm) * 1e6) / 1e6);
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

function safeJson(file) {
  try {
    return file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  } catch {
    return null;
  }
}

export class RagEngine {
  constructor({
    indexFile = null,
    embedding = {},
    logger = null,
    fetchImpl = globalThis.fetch,
    maxVectors = 2000,
  } = {}) {
    this.indexFile = indexFile;
    this.logger = logger;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.maxVectors = Math.max(100, Number(maxVectors) || 2000);

    this.embeddingMode = String(embedding?.mode || process.env.MC_AGENT_EMBEDDING_MODE || 'auto').trim().toLowerCase();
    this.embeddingUrl = String(embedding?.url || process.env.MC_AGENT_EMBEDDING_URL || '').trim();
    this.embeddingModel = String(embedding?.model || process.env.MC_AGENT_EMBEDDING_MODEL || 'text-embedding-3-small').trim();
    this.embeddingApiKey = String(embedding?.apiKey || process.env.MC_AGENT_EMBEDDING_API_KEY || '').trim();
    this.embeddingTimeoutMs = Math.max(500, Number(embedding?.timeoutMs) || 8000);

    this._queryCache = new Map();
    this._pendingJobs = new Set();
    this._vectors = new Map(); // docId -> { hash, vector, updatedAt }
    this._loadIndex();
  }

  remoteEnabled() {
    return !['local', 'off', 'none', 'disabled'].includes(this.embeddingMode)
      && Boolean(this.embeddingUrl)
      && typeof this.fetchImpl === 'function';
  }

  _endpointUrl() {
    const raw = this.embeddingUrl.replace(/\/+$/, '');
    if (/\/embeddings$/i.test(raw)) return raw;
    if (/\/v1$/i.test(raw)) return `${raw}/embeddings`;
    return `${raw}/v1/embeddings`;
  }

  _loadIndex() {
    const raw = safeJson(this.indexFile);
    if (!raw || typeof raw !== 'object' || !raw.vectors || typeof raw.vectors !== 'object') return;
    if (raw.model && this.embeddingModel && raw.model !== this.embeddingModel) return;
    for (const [docId, entry] of Object.entries(raw.vectors)) {
      if (!entry?.hash || !Array.isArray(entry.vector) || !entry.vector.length) continue;
      this._vectors.set(docId, {
        hash: String(entry.hash),
        vector: entry.vector,
        updatedAt: entry.updatedAt || null,
      });
    }
  }

  _saveIndex() {
    if (!this.indexFile) return;
    try {
      if (this._vectors.size > this.maxVectors) {
        const sorted = [...this._vectors.entries()]
          .sort((a, b) => String(a[1].updatedAt || '').localeCompare(String(b[1].updatedAt || '')));
        for (const [key] of sorted.slice(0, this._vectors.size - this.maxVectors)) {
          this._vectors.delete(key);
        }
      }
      mkdirSync(path.dirname(this.indexFile), { recursive: true });
      const payload = {
        version: 1,
        model: this.embeddingModel,
        updatedAt: new Date().toISOString(),
        vectors: Object.fromEntries(this._vectors.entries()),
      };
      const tmp = `${this.indexFile}.${process.pid}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      renameSync(tmp, this.indexFile);
    } catch (e) {
      this.logger?.debug?.(`rag index save failed: ${e.message}`);
    }
  }

  async embedTexts(texts) {
    if (!this.remoteEnabled() || !Array.isArray(texts) || !texts.length) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.embeddingTimeoutMs);
    timer.unref?.();
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (this.embeddingApiKey) headers.Authorization = `Bearer ${this.embeddingApiKey}`;
      const resp = await this.fetchImpl(this._endpointUrl(), {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: this.embeddingModel, input: texts }),
        signal: controller.signal,
      });
      if (!resp?.ok) return null;
      const body = await resp.json();
      const rows = Array.isArray(body?.data) ? body.data : [];
      if (rows.length !== texts.length) return null;
      const ordered = rows.slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      return ordered.map((row) => normalizeVector(row?.embedding));
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async embedQuery(query) {
    if (!this.remoteEnabled()) return null;
    const key = `${this.embeddingModel}:${String(query || '').trim().toLowerCase()}`;
    if (this._queryCache.has(key)) return this._queryCache.get(key);
    const vecs = await this.embedTexts([String(query || '').trim()]);
    const vec = vecs?.[0] || null;
    if (vec) {
      this._queryCache.set(key, vec);
      if (this._queryCache.size > 128) {
        const first = this._queryCache.keys().next().value;
        this._queryCache.delete(first);
      }
    }
    return vec;
  }

  getCachedVector(docId, textHash) {
    const hit = this._vectors.get(docId);
    if (!hit || hit.hash !== textHash) return null;
    return hit.vector;
  }

  /**
   * Ensure remote embeddings exist for the given documents (batching missing
   * or changed hashes). Safe no-op when remote embeddings are disabled.
   */
  async indexDocuments(docs, { background = false } = {}) {
    if (!this.remoteEnabled() || !Array.isArray(docs) || !docs.length) {
      return { indexed: 0, total: docs?.length || 0, mode: 'local' };
    }
    const missing = [];
    for (const doc of docs) {
      if (!doc?.docId || !doc?.text) continue;
      const h = doc.textHash || hashText(doc.text);
      const cached = this._vectors.get(doc.docId);
      if (cached && cached.hash === h) continue;
      missing.push({ docId: doc.docId, hash: h, text: doc.text.slice(0, 2000) });
    }
    if (!missing.length) return { indexed: 0, total: docs.length, mode: 'hybrid' };

    const run = async () => {
      let indexed = 0;
      const batchSize = 32;
      for (let i = 0; i < missing.length; i += batchSize) {
        const batch = missing.slice(i, i + batchSize);
        const vectors = await this.embedTexts(batch.map((b) => b.text));
        if (!vectors) break;
        const at = new Date().toISOString();
        for (let j = 0; j < batch.length; j++) {
          if (!vectors[j]) continue;
          this._vectors.set(batch[j].docId, {
            hash: batch[j].hash,
            vector: vectors[j],
            updatedAt: at,
          });
          indexed++;
        }
      }
      if (indexed > 0) this._saveIndex();
      return { indexed, total: docs.length, mode: 'hybrid' };
    };

    if (background) {
      const job = run().catch(() => {}).finally(() => this._pendingJobs.delete(job));
      this._pendingJobs.add(job);
      return { indexed: 0, pending: missing.length, total: docs.length, mode: 'hybrid' };
    }
    return await run();
  }

  async flushPending() {
    if (!this._pendingJobs.size) return;
    await Promise.allSettled([...this._pendingJobs]);
  }

  /**
   * Hybrid BM25 + Cosine Vector + RRF + Scope/Spatial/Recency retrieval over
   * arbitrary normalized memory documents:
   *   { docId, domain, id, text, scope, pos?, updatedAt?, priority?, summary, data }
   */
  async search(docs, {
    query = '',
    scope = null,
    allScopes = false,
    position = null,
    limit = 10,
    minScore = 0.05,
    useRemote = true,
  } = {}) {
    const cleanQuery = String(query || '').trim();
    const maxResults = Math.max(1, Math.min(100, Number(limit) || 10));
    const targetServer = scope?.serverKey ? String(scope.serverKey).toLowerCase() : null;
    const targetDim = scope?.dimension ? String(scope.dimension).toLowerCase() : null;

    const filtered = allScopes || !targetServer
      ? docs
      : docs.filter((d) => {
        const ds = String(d.scope?.serverKey || 'local').toLowerCase();
        const dd = String(d.scope?.dimension || 'overworld').toLowerCase();
        return ds === targetServer && (!targetDim || dd === targetDim);
      });

    if (!filtered.length) {
      return { mode: this.remoteEnabled() ? 'hybrid' : 'local', totalCandidates: 0, hits: [] };
    }

    // No query -> return most recent / spatially closest entries
    if (!cleanQuery) {
      const ranked = filtered
        .map((doc) => {
          const dist = position && doc.pos
            ? Math.round(Math.hypot(doc.pos.x - position.x, (doc.pos.y ?? position.y) - position.y, doc.pos.z - position.z) * 10) / 10
            : null;
          return {
            ...doc,
            distance: dist,
            score: 1,
            lexicalScore: 0,
            vectorScore: 0,
          };
        })
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
        .slice(0, maxResults);
      return { mode: 'recent', totalCandidates: filtered.length, hits: ranked };
    }

    // 1) BM25 lexical scoring
    const queryTokens = [...new Set(tokenizeForRag(cleanQuery))];
    const docTokensList = filtered.map((doc) => tokenizeForRag(doc.text));
    const N = filtered.length;
    const df = new Map();
    let totalLen = 0;
    const tfList = docTokensList.map((toks) => {
      totalLen += toks.length;
      const tf = new Map();
      for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
      for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
      return { tf, len: toks.length };
    });
    const avgLen = Math.max(1, totalLen / Math.max(1, N));
    const qLower = cleanQuery.toLowerCase();

    const lexicalScores = filtered.map((doc, idx) => {
      const { tf, len } = tfList[idx];
      let score = 0;
      for (const qt of queryTokens) {
        const freq = tf.get(qt) || 0;
        if (!freq) continue;
        const docFreq = df.get(qt) || 0;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        const num = freq * (BM25_K1 + 1);
        const denom = freq + BM25_K1 * (1 - BM25_B + BM25_B * (len / avgLen));
        score += idf * (num / denom);
      }
      // Exact substring bonus for short phrases/IDs
      if (qLower.length >= 2 && String(doc.text || '').toLowerCase().includes(qLower)) {
        score += 1.5;
      }
      return score;
    });

    // Normalize lexical scores to [0, 1]
    const maxLex = Math.max(0.0001, ...lexicalScores);
    const normLex = lexicalScores.map((s) => (s > 0 ? Math.min(1, s / maxLex) : 0));

    // 2) Optional dense vector cosine scoring
    let queryVec = null;
    let usedRemote = false;
    if (useRemote && this.remoteEnabled()) {
      // Index any missing vectors in the candidate set on demand (fast for small sets, bounded)
      if (filtered.length <= 64) {
        await this.indexDocuments(filtered, { background: false });
      } else {
        this.indexDocuments(filtered, { background: true });
      }
      queryVec = await this.embedQuery(cleanQuery);
      if (queryVec) usedRemote = true;
    }

    const vectorScores = filtered.map((doc) => {
      if (!queryVec) return 0;
      const h = doc.textHash || hashText(doc.text);
      const vec = doc.embedding || this.getCachedVector(doc.docId, h);
      if (!vec) return 0;
      return Math.max(0, cosineSimilarity(queryVec, vec));
    });

    // 3) Rank-based Reciprocal Rank Fusion (RRF) + blended score
    const lexOrder = filtered.map((_, i) => i).filter((i) => lexicalScores[i] > 0).sort((a, b) => lexicalScores[b] - lexicalScores[a]);
    const vecOrder = usedRemote
      ? filtered.map((_, i) => i).filter((i) => vectorScores[i] > 0.15).sort((a, b) => vectorScores[b] - vectorScores[a])
      : [];

    const lexRank = new Map(lexOrder.map((idx, r) => [idx, r + 1]));
    const vecRank = new Map(vecOrder.map((idx, r) => [idx, r + 1]));

    const nowMs = Date.now();
    const hits = [];
    for (let i = 0; i < filtered.length; i++) {
      const lex = normLex[i];
      const vec = vectorScores[i];
      if (lex <= 0 && vec < 0.2) continue;

      const doc = filtered[i];
      let rrf = 0;
      if (lexRank.has(i)) rrf += 1 / (RRF_K + lexRank.get(i));
      if (vecRank.has(i)) rrf += 1 / (RRF_K + vecRank.get(i));
      // Blend normalized raw relevance with RRF so single-modality hits still have intuitive 0..1 scores
      const rawBlend = usedRemote && vec > 0 ? (0.45 * lex + 0.55 * vec) : lex;
      let score = rawBlend * 0.8 + Math.min(1, rrf * RRF_K) * 0.2;

      // Scope match bonus when searching across allScopes
      if (allScopes && targetServer) {
        const sameServer = String(doc.scope?.serverKey || '').toLowerCase() === targetServer;
        const sameDim = !targetDim || String(doc.scope?.dimension || '').toLowerCase() === targetDim;
        if (sameServer && sameDim) score *= 1.15;
        else if (sameServer) score *= 1.05;
      }

      // Spatial proximity bonus
      let dist = null;
      if (position && doc.pos && Number.isFinite(Number(doc.pos.x)) && Number.isFinite(Number(doc.pos.z))) {
        dist = Math.round(Math.hypot(
          Number(doc.pos.x) - Number(position.x),
          (Number(doc.pos.y ?? position.y) - Number(position.y)),
          Number(doc.pos.z) - Number(position.z),
        ) * 10) / 10;
        if (dist <= 32) score *= 1.12;
        else if (dist <= 96) score *= 1.05;
      }

      // Gentle recency boost (within 24h)
      const updatedMs = Date.parse(doc.updatedAt || '');
      if (Number.isFinite(updatedMs) && nowMs - updatedMs < 24 * 60 * 60 * 1000) {
        score *= 1.04;
      }

      if (score < minScore) continue;
      hits.push({
        docId: doc.docId,
        domain: doc.domain,
        id: doc.id,
        scope: doc.scope,
        pos: doc.pos || null,
        distance: dist,
        summary: doc.summary,
        score: Math.round(score * 1000) / 1000,
        lexicalScore: Math.round(lex * 1000) / 1000,
        vectorScore: Math.round(vec * 1000) / 1000,
        updatedAt: doc.updatedAt || null,
        data: doc.data,
      });
    }

    hits.sort((a, b) => b.score - a.score || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return {
      mode: usedRemote ? 'hybrid' : 'local_bm25',
      totalCandidates: filtered.length,
      hits: hits.slice(0, maxResults),
    };
  }

  stats() {
    return {
      mode: this.remoteEnabled() ? 'hybrid' : 'local_bm25',
      remoteConfigured: this.remoteEnabled(),
      embeddingModel: this.remoteEnabled() ? this.embeddingModel : null,
      cachedVectors: this._vectors.size,
      indexFile: this.indexFile,
      pendingJobs: this._pendingJobs.size,
    };
  }
}
