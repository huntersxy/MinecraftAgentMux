/**
 * Unified MemoryHub (`MemoryHub`) — Single RAG-Enhanced Memory Module.
 *
 * Unifies all four MinecraftAgentMux persistent memory stores under one roof:
 *   1. `world`      (WorldMemory: scoped facts, stations, protected structures, routes)
 *   2. `experience` (ExperienceMemory: distilled Worker task lessons & pitfalls)
 *   3. `incidents`  (IncidentMemory: deaths, damage events, hazard candidates & risks)
 *   4. `chests`     (ChestMemory: inspected container inventories & coordinates)
 *
 * Every store is projected into normalized documents indexed by `RagEngine`
 * (BM25 + CJK bigrams + optional remote embeddings + RRF + spatial/recency boosts)
 * so a single `search` or `context_pack` call retrieves cross-domain knowledge.
 */
import { EpisodeMemory } from './episodes.js';
import { TaskLearning } from './learning.js';
import { finishWithin } from '../util.js';
import { normalizeScope, sameScope } from './scope.js';
import path from 'node:path';
import { WorldMemory } from '../world-memory.js';
import { ExperienceMemory } from '../experience-memory.js';
import { IncidentMemory } from '../incident-memory.js';
import { ChestMemory } from '../skills/chest-memory.js';
import { RagEngine, hashText } from './rag-engine.js';

export const MEMORY_DOMAINS = Object.freeze(['world', 'experience', 'incidents', 'chests']);

function parseScopeKey(rawKey) {
  const parts = String(rawKey || 'local|overworld').split('|');
  return {
    serverKey: (parts[0] || 'local').toLowerCase(),
    dimension: (parts[1] || 'overworld').toLowerCase(),
  };
}

function posLabel(pos) {
  if (!pos || !Number.isFinite(Number(pos.x)) || !Number.isFinite(Number(pos.z))) return '';
  const y = Number.isFinite(Number(pos.y)) ? Math.round(Number(pos.y)) : '?';
  return `@(${Math.round(Number(pos.x))},${y},${Math.round(Number(pos.z))})`;
}

function normalizeDomains(domains) {
  if (!domains) return [...MEMORY_DOMAINS];
  const raw = Array.isArray(domains) ? domains : String(domains).split(',');
  const out = raw
    .map((d) => String(d || '').trim().toLowerCase())
    .filter((d) => MEMORY_DOMAINS.includes(d));
  return out.length ? [...new Set(out)] : [...MEMORY_DOMAINS];
}

export class MemoryHub {
  constructor({
    stateDir = null,
    world = null,
    experience = null,
    incidents = null,
    chests = null,
    rag = null,
    embedding = {},
    maxEntries = 500,
    maxExperiences = 500,
    maxEpisodes = 2000,
    serverMods = null,
    currentScope = null,
    logger = null,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.stateDir = stateDir;
    this.serverMods = serverMods;
    this.logger = logger;

    this.world = world || new WorldMemory(
      stateDir ? path.join(stateDir, 'world-memory.json') : null,
      { maxEntries },
    );
    this.episodes = experience?.episodes || new EpisodeMemory(
      stateDir ? path.join(stateDir, 'task-episodes.json') : null, { limit: maxEpisodes },
    );
    this.experience = experience || new ExperienceMemory(
      stateDir ? path.join(stateDir, 'experience-memory.json') : null,
      { maxEntries: maxExperiences, episodes: this.episodes, embedding, logger, fetchImpl },
    );
    this.learning = new TaskLearning(this.experience, logger, currentScope);
    this.incidents = incidents || new IncidentMemory(
      stateDir ? path.join(stateDir, 'incident-memory.json') : null,
    );
    this.chests = chests || new ChestMemory(
      stateDir ? path.join(stateDir, 'chest-memory.json') : null,
    );
    this.rag = rag || new RagEngine({
      indexFile: stateDir ? path.join(stateDir, 'memory-rag-index.json') : null,
      embedding,
      logger,
      fetchImpl,
    });
  }

  _collectWorldDocs() {
    const docs = [];
    this.world?.pruneExpired?.();
    const scopes = this.world?.data?.scopes || {};
    for (const [sk, bucket] of Object.entries(scopes)) {
      const scope = normalizeScope(bucket.serverKey ? bucket : parseScopeKey(sk));
      for (const entry of Object.values(bucket.entries || {})) {
        if (!entry) continue;
        const valText = entry.value && typeof entry.value === 'object'
          ? JSON.stringify(entry.value).slice(0, 600)
          : String(entry.value ?? '');
        const pos = entry.pos || entry.value?.origin || entry.value?.pos || entry.value?.center || null;
        const text = [entry.key, entry.category, entry.note, valText].filter(Boolean).join(' ');
        const summary = `[world/${entry.category || 'general'}] ${entry.key}${posLabel(pos)}${entry.note ? `: ${entry.note}` : ''}`;
        docs.push({
          docId: `world:${sk}:${entry.key}`,
          domain: 'world',
          id: entry.id || entry.key,
          scope,
          pos,
          updatedAt: entry.updatedAt || entry.createdAt || null,
          text,
          textHash: hashText(text),
          summary,
          data: {
            key: entry.key,
            category: entry.category,
            note: entry.note || null,
            value: entry.value,
          },
        });
      }
    }
    return docs;
  }

  _collectExperienceDocs() {
    const docs = [];
    const entries = Array.isArray(this.experience?.data?.entries) ? this.experience.data.entries : [];
    for (const entry of entries) {
      if (!entry) continue;
      const text = [
        entry.task,
        entry.summary,
        ...(Array.isArray(entry.lessons) ? entry.lessons : []),
        ...(Array.isArray(entry.tags) ? entry.tags : []),
        ...(Array.isArray(entry.tools) ? entry.tools : []),
        entry.outcome,
      ].filter(Boolean).join(' ');
      const lessonHint = Array.isArray(entry.lessons) && entry.lessons.length
        ? ` | lessons: ${entry.lessons.slice(0, 2).join('; ')}`
        : '';
      docs.push({
        docId: `experience:${entry.id}`,
        domain: 'experience',
        id: entry.id,
        scope: entry.scope || { serverKey: 'local', dimension: 'overworld' },
        pos: null,
        updatedAt: entry.updatedAt || entry.createdAt || null,
        text,
        textHash: hashText(text),
        embedding: entry.embeddingModel === this.rag.embeddingModel && Array.isArray(entry.embedding) && entry.embedding.length ? entry.embedding : null,
        summary: `[experience/${entry.outcome || 'completed'}] ${entry.task}: ${entry.summary}${lessonHint}`,
        data: {
          task: entry.task,
          summary: entry.summary,
          lessons: entry.lessons || [],
          tags: entry.tags || [],
          tools: entry.tools || [],
          outcome: entry.outcome,
          attempts: entry.attempts || 1,
          source: entry.source,
          ...(entry.performance && { performance: entry.performance }),
        },
      });
    }
    return docs;
  }

  _collectIncidentDocs(filterScope = null) {
    const docs = [];
    for (const h of this.incidents.activeHazards({ scope: filterScope, limit: this.incidents.hazardLimit })) {
      const key = h.key;
      const scope = h.scope || parseScopeKey(key.split('|').slice(0, 2).join('|'));
      const pos = h.position || null;
      const text = [
        'hazard danger risk 危险 伤害',
        h.sourceName,
        h.sourceKind,
        h.type,
        h.evidence,
      ].filter(Boolean).join(' ');
      docs.push({
        docId: `incident:hazard:${key}`,
        domain: 'incidents',
        id: key,
        scope,
        pos,
        updatedAt: h.lastAt || h.at || null,
        text,
        textHash: hashText(text),
        summary: `[risk/${h.sourceKind || 'unknown'}] ${h.sourceName || 'hazard'}${posLabel(pos)} (confidence=${h.confidence ?? '?'}, count=${h.count ?? 1})`,
        data: {
          kind: 'hazard',
          sourceName: h.sourceName,
          sourceKind: h.sourceKind,
          confidence: h.confidence,
          count: h.count,
          radius: h.radius,
          evidence: h.evidence || null,
        },
      });
    }

    for (const inc of this.incidents.searchableIncidents(filterScope)) {
      const pos = inc.position || null;
      const text = [
        inc.type,
        inc.sourceName,
        inc.sourceKind,
        inc.message,
        inc.evidence,
        inc.type === 'death' ? 'death died 死亡 死因' : 'damage hurt 受伤',
      ].filter(Boolean).join(' ');
      docs.push({
        docId: `incident:ev:${inc.id || inc.at}`,
        domain: 'incidents',
        id: inc.id || inc.at,
        scope: inc.scope || { serverKey: 'local', dimension: 'overworld' },
        pos,
        updatedAt: inc.at || null,
        text,
        textHash: hashText(text),
        summary: `[incident/${inc.type || 'damage'}] ${inc.sourceName || inc.message || 'unknown'}${posLabel(pos)}`,
        data: {
          kind: 'incident',
          type: inc.type,
          sourceName: inc.sourceName || null,
          sourceKind: inc.sourceKind || null,
          message: inc.message || null,
        },
      });
    }
    return docs;
  }

  _collectChestDocs() {
    const docs = [];
    const servers = this.chests?.data?.servers || {};
    for (const [serverKey, dims] of Object.entries(servers)) {
      for (const [dimension, bucket] of Object.entries(dims || {})) {
        for (const [coordKey, entry] of Object.entries(bucket || {})) {
          if (!entry) continue;
          const itemPairs = Object.entries(entry.counts || {})
            .sort((a, b) => Number(b[1]) - Number(a[1]))
            .map(([name, count]) => `${name}x${count}`);
          const text = [
            'chest container storage 箱子 仓库 物资',
            entry.block,
            entry.title,
            ...Object.keys(entry.counts || {}),
            ...itemPairs.slice(0, 20),
          ].filter(Boolean).join(' ');
          docs.push({
            docId: `chest:${serverKey}|${dimension}|${coordKey}`,
            domain: 'chests',
            id: `${serverKey}|${dimension}|${coordKey}`,
            scope: normalizeScope(entry.scope || { serverKey, dimension }),
            pos: entry.pos || null,
            updatedAt: entry.lastInspectedAt || null,
            text,
            textHash: hashText(text),
            summary: `[chest/${entry.block || 'chest'}]${posLabel(entry.pos)}: ${itemPairs.slice(0, 8).join(', ') || '(empty)'}`,
            data: {
              block: entry.block,
              title: entry.title || null,
              totalItems: entry.totalItems || 0,
              counts: entry.counts || {},
            },
          });
        }
      }
    }
    return docs;
  }

  _collectDocuments({ domains = null, scope = null } = {}) {
    const active = normalizeDomains(domains);
    const docs = [];
    if (active.includes('world')) docs.push(...this._collectWorldDocs());
    if (active.includes('experience')) docs.push(...this._collectExperienceDocs());
    if (active.includes('incidents')) docs.push(...this._collectIncidentDocs(scope));
    if (active.includes('chests')) docs.push(...this._collectChestDocs());
    return { domains: active, docs };
  }

  formatContextBlock(hits, { maxLines = 10 } = {}) {
    if (!Array.isArray(hits) || !hits.length) return '';
    return hits.slice(0, maxLines).map((h, idx) => {
      const dist = h.distance !== null && h.distance !== undefined ? ` (${h.distance}m)` : '';
      return `${idx + 1}. ${h.summary}${dist} [score=${h.score}]`;
    }).join('\n');
  }

  async search({
    query = '',
    scope = null,
    domains = null,
    allScopes = false,
    position = null,
    limit = 10,
    minScore = 0.05,
    useRemote = true,
  } = {}) {
    const { domains: activeDomains, docs } = this._collectDocuments({ domains, scope: allScopes ? null : scope });
    const res = await this.rag.search(docs, {
      query,
      scope,
      allScopes,
      position,
      limit,
      minScore,
      useRemote,
    });
    return {
      ok: true,
      action: 'search',
      mode: res.mode,
      query: String(query || '').trim(),
      domains: activeDomains,
      totalCandidates: res.totalCandidates,
      count: res.hits.length,
      hits: res.hits,
      contextBlock: this.formatContextBlock(res.hits),
    };
  }

  async contextPack({
    query = '',
    domains = null,
    useRemote = true,
    scope = null,
    position = null,
    limit = 8,
    allScopes = false,
  } = {}) {
    const res = await this.search({
      query, domains, useRemote,
      scope,
      allScopes,
      position,
      limit,
      minScore: 0.05,
    });
    const grouped = { world: [], experience: [], incidents: [], chests: [] };
    for (const hit of res.hits) {
      if (grouped[hit.domain]) grouped[hit.domain].push(hit);
    }
    return {
      ok: true,
      action: 'context_pack',
      ...(this.serverMods && !domains && { modHints: this.serverMods.hints(query) }),
      mode: res.mode,
      query: res.query,
      count: res.count,
      grouped,
      hits: res.hits,
      contextBlock: res.contextBlock,
    };
  }

  async directiveHints({ scope, query, position }) {
    // Keep directive delivery responsive on slow or unavailable remote services.
    const options = { scope, query, position, limit: 10 };
    const pending = this.contextPack(options);
    const pack = await finishWithin(pending, 500)
      ? await pending
      : await this.contextPack({ ...options, useRemote: false });
    const { experiences } = this.experience.searchResult({
      ...pack, hits: pack.grouped.experience.slice(0, 5),
    }, scope);
    const facts = pack.hits.filter((hit) => hit.domain !== 'experience').slice(0, 5);
    return { experiences, context: [pack.modHints, this.formatContextBlock(facts).slice(0, 1200)].filter(Boolean).join('\n') };
  }

  async reindex({ domains = null, scope = null } = {}) {
    const { domains: activeDomains, docs } = this._collectDocuments({ domains, scope });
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

  stats({ scope = null } = {}) {
    const inScope = (item) => !scope || sameScope(item.scope, scope);
    const worldSum = this.world.summary(scope);
    const expSum = this.experience.summary(scope);
    const incSum = {
      incidents: this.incidents.data.incidents.filter(inScope).length,
      hazards: this.incidents.activeHazards({ scope, limit: 1000 }).length,
      candidates: Object.values(this.incidents.data.candidates).filter(inScope).length,
    };
    const chestCount = this._collectChestDocs().filter(inScope).length;
    return {
      ok: true,
      action: 'stats',
      scope,
      episodes: { entries: this.episodes.rows.filter(inScope).length, limit: this.episodes.limit },
      domains: {
        world: worldSum,
        experience: expSum,
        incidents: incSum,
        chests: { containers: chestCount, file: this.chests?.filePath || null },
      },
      rag: this.rag.stats(),
    };
  }

  /**
   * Unified MCP/REST action router for `mc_memory`.
   * Preserves every legacy world / incident / experience action while adding
   * unified cross-domain RAG actions: `search`, `rag_search`, `query`, `retrieve`,
   * `context_pack`, `stats`, `rag_status`, `reindex`.
   */
  async handle(args = {}, scope = null, { position = null } = {}) {
    const action = String(args.action || 'recall').trim().toLowerCase();
    const refPos = args.position || args.pos || position || null;

    if (this.serverMods && ['mods', 'remember_mod', 'forget_mod'].includes(action)) {
      return this.serverMods.handle({ ...args, action });
    }

    // Raw episodes are queried deliberately, never fed into embeddings or
    // Worker context. Only the reusable summary participates in RAG.
    if (action === 'episodes') return this.episodes.list({ ...args, scope: args.allScopes === true ? null : scope });
    if (action === 'clear_episodes') return this.episodes.clear(args, scope);
    if (action === 'strategy_stats') return this.learning.stats({ ...args, scope: args.allScopes === true ? null : scope });

    // 1) Unified cross-domain RAG actions
    if (['search', 'rag_search', 'query', 'retrieve'].includes(action)) {
      return await this.search({
        query: args.query || args.task || args.key || '',
        scope,
        domains: args.domains,
        allScopes: args.allScopes === true,
        position: refPos,
        limit: args.limit ?? 10,
        minScore: args.minScore ?? 0.05,
      });
    }
    if (action === 'context_pack') {
      return await this.contextPack({
        query: args.query || args.task || '',
        domains: args.domains,
        scope,
        position: refPos,
        limit: args.limit ?? 8,
        allScopes: args.allScopes === true,
      });
    }
    if (action === 'reindex') {
      return await this.reindex({ domains: args.domains, scope: args.allScopes === true ? null : scope });
    }
    if (['stats', 'rag_status', 'hub_stats'].includes(action)) {
      return this.stats({ scope: args.allScopes === true ? null : scope });
    }

    // Preserve the experience-specific response while sharing the same
    // filtering, scoring and remote fallback as all other public searches.
    if (['search_experiences', 'experience_search', 'search_experience'].includes(action)) {
      const res = await this.search({
        query: args.query || args.text || args.task || '', domains: ['experience'], scope,
        allScopes: args.allScopes === true, limit: args.limit ?? 5, minScore: args.minScore,
      });
      return this.experience.searchResult(res, scope);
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
      return this.incidents.handle(args, scope);
    }

    // 4) World memory actions (remember, recall, forget, snapshot, stations, structures, is_protected)
    return this.world.handle(args, scope);
  }
}
