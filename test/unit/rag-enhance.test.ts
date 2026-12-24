import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import type {
  ClockPort,
  EnvPort,
  HttpClientPort,
  HttpRequestInit,
  HttpResponsePort,
  LoggerPort,
} from '../../src/ports/platform.ts';
import { nodePlatform } from '../../src/runtime/platform/node.ts';
import {
  applyPostgresMigrations,
  createPostgresPool,
  type PgPool,
  type SqlQueryable,
} from '../../src/runtime/storage/postgres.ts';
import { createPostgresMemoryRepository } from '../../src/runtime/storage/postgres-memory-repository.ts';
import {
  cosineSimilarity,
  createMemoryModule,
  createMemoryHub,
  hashText,
  normalizeVector,
  RagEngine,
  scopeKey as toScopeKey,
  tokenizeForRag,
  type CandidateRecord,
  type ChestRecord,
  type EmbeddingOptions,
  type EpisodeQuery,
  type EpisodeRecord,
  type ExperienceRecord,
  type HazardRecord,
  type IncidentRecord,
  type JsonRecord,
  type MemoryDocument,
  type MemoryHint,
  type MemoryRepository,
  type MemoryScope,
  type RagVectorRecord,
  type WorldEntryRecord,
} from '../../src/modules/memory/index.ts';
import {
  createContextBroker,
  type Affiliation,
  type ContextProviderQuery,
  type MemorySinkPort,
  type OwnershipEvidence,
  type PassiveMemoryEvent,
  type PassiveMemoryEventType,
  type WorldSignal,
  type WorldSignalScope,
} from '../../src/modules/perception/index.ts';
import {
  createPerceptionMemorySink,
  type PerceptionMemoryBackend,
} from '../../src/runtime/adapters/perception-memory-sink.ts';
import {
  createMemoryContextProvider,
  createMemoryContextProviders,
  type MemoryContextDirectiveOptions,
  type MemoryContextSearchOptions,
  type MemoryContextSource,
} from '../../src/runtime/adapters/memory-context-provider.ts';

const BASE = 1_800_000_000_000;
const TEST_SCOPE: MemoryScope = { serverKey: '127.0.0.1:25565', dimension: 'overworld' };
const OTHER_SCOPE: MemoryScope = { serverKey: 'other.example:25565', dimension: 'overworld' };
const EMPTY_ENV: EnvPort = { get: (): string | undefined => undefined };

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function at<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) throw new Error(`missing item at index ${String(index)}`);
  return value;
}

function hasVector(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

function makeClock(startMs: number): { readonly clock: ClockPort; advance(ms: number): void } {
  let current = startMs;
  return {
    clock: {
      nowMs: (): number => current,
      nowIso: (): string => new Date(current).toISOString(),
    },
    advance(ms: number): void {
      current += ms;
    },
  };
}

class RecordingLogger implements LoggerPort {
  readonly entries: { readonly level: string; readonly message: string }[] = [];

  debug(message: string): void {
    this.entries.push({ level: 'debug', message });
  }

  info(message: string): void {
    this.entries.push({ level: 'info', message });
  }

  warn(message: string): void {
    this.entries.push({ level: 'warn', message });
  }

  error(message: string): void {
    this.entries.push({ level: 'error', message });
  }
}

/* -------------------------------------------------------------------------- */
/* In-memory repository (mirrors the PostgreSQL repository semantics)         */
/* -------------------------------------------------------------------------- */

class InMemoryRepository implements MemoryRepository {
  private readonly worldRows = new Map<string, WorldEntryRecord>();
  private readonly episodeRows = new Map<string, EpisodeRecord>();
  private readonly experienceRows = new Map<string, ExperienceRecord>();
  private readonly incidentRows = new Map<string, IncidentRecord>();
  private readonly hazardRows = new Map<string, HazardRecord>();
  private readonly candidateRows = new Map<string, CandidateRecord>();
  private readonly chestRows = new Map<string, ChestRecord>();
  private readonly vectorRows = new Map<string, RagVectorRecord>();

  private static worldKey(entry: WorldEntryRecord): string {
    return `${toScopeKey(entry.scope)}::${entry.key}`;
  }

  private static chestKey(scopeKeyValue: string, pos: { readonly x: number; readonly y: number; readonly z: number }): string {
    return `${scopeKeyValue}::${String(Math.floor(pos.x))},${String(Math.floor(pos.y))},${String(Math.floor(pos.z))}`;
  }

  listWorldEntries(scopeKeyFilter: string | null): Promise<WorldEntryRecord[]> {
    const rows = [...this.worldRows.values()]
      .filter((row) => scopeKeyFilter === null || toScopeKey(row.scope) === scopeKeyFilter)
      .map((row) => clone(row))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return Promise.resolve(rows);
  }

  upsertWorldEntry(entry: WorldEntryRecord): Promise<void> {
    this.worldRows.set(InMemoryRepository.worldKey(entry), clone(entry));
    return Promise.resolve();
  }

  upsertWorldEntries(entries: readonly WorldEntryRecord[]): Promise<void> {
    for (const entry of entries) this.worldRows.set(InMemoryRepository.worldKey(entry), clone(entry));
    return Promise.resolve();
  }

  deleteWorldEntries(scopeKeyValue: string, keys: readonly string[]): Promise<number> {
    let removed = 0;
    for (const [mapKey, entry] of [...this.worldRows.entries()]) {
      if (toScopeKey(entry.scope) === scopeKeyValue && keys.includes(entry.key)) {
        this.worldRows.delete(mapKey);
        removed += 1;
      }
    }
    return Promise.resolve(removed);
  }

  deleteExpiredWorldEntries(nowIso: string): Promise<number> {
    const nowMs = Date.parse(nowIso);
    let removed = 0;
    for (const [mapKey, entry] of [...this.worldRows.entries()]) {
      if (entry.expiresAt !== undefined && Date.parse(entry.expiresAt) <= nowMs) {
        this.worldRows.delete(mapKey);
        removed += 1;
      }
    }
    return Promise.resolve(removed);
  }

  trimWorldEntries(maxEntries: number): Promise<void> {
    if (this.worldRows.size <= maxEntries) return Promise.resolve();
    const sorted = [...this.worldRows.entries()].sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
    for (const [mapKey] of sorted.slice(0, sorted.length - maxEntries)) this.worldRows.delete(mapKey);
    return Promise.resolve();
  }

  hasEpisode(id: string): Promise<boolean> {
    return Promise.resolve(this.episodeRows.has(id));
  }

  insertEpisodes(entries: readonly EpisodeRecord[]): Promise<void> {
    for (const entry of entries) {
      if (!this.episodeRows.has(entry.id)) this.episodeRows.set(entry.id, clone(entry));
    }
    return Promise.resolve();
  }

  listEpisodes(query: EpisodeQuery): Promise<EpisodeRecord[]> {
    const rows = [...this.episodeRows.values()]
      .filter((row) => {
        if (query.scopeKey !== undefined && toScopeKey(row.scope) !== query.scopeKey) return false;
        if (query.experienceId !== undefined && row.experienceId !== query.experienceId) return false;
        if (query.tool !== undefined && row.tool !== query.tool) return false;
        if (query.target !== undefined && row.target !== query.target) return false;
        if (query.outcome !== undefined && row.outcome !== query.outcome) return false;
        if (query.strategy !== undefined && row.strategy !== query.strategy) return false;
        if (query.taskId !== undefined) {
          const matches = [row.taskId, row.jobId, row.goalId, row.parentTaskId, row.stepId, row.attemptId];
          if (!matches.includes(query.taskId)) return false;
        }
        return true;
      })
      .map((row) => clone(row))
      .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
    return Promise.resolve(rows);
  }

  clearEpisodes(scopeKeyValue: string): Promise<number> {
    let removed = 0;
    for (const [id, row] of [...this.episodeRows.entries()]) {
      if (toScopeKey(row.scope) === scopeKeyValue) {
        this.episodeRows.delete(id);
        removed += 1;
      }
    }
    return Promise.resolve(removed);
  }

  trimEpisodes(limit: number): Promise<void> {
    const sorted = [...this.episodeRows.values()].sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
    const keep = new Set(sorted.slice(0, Math.max(0, limit)).map((row) => row.id));
    for (const id of [...this.episodeRows.keys()]) {
      if (!keep.has(id)) this.episodeRows.delete(id);
    }
    return Promise.resolve();
  }

  listExperiences(scopeKeyFilter: string | null): Promise<ExperienceRecord[]> {
    const rows = [...this.experienceRows.values()]
      .filter((row) => scopeKeyFilter === null || toScopeKey(row.scope) === scopeKeyFilter)
      .map((row) => clone(row))
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || b.id.localeCompare(a.id));
    return Promise.resolve(rows);
  }

  getExperience(id: string): Promise<ExperienceRecord | null> {
    const row = this.experienceRows.get(id);
    return Promise.resolve(row ? clone(row) : null);
  }

  upsertExperience(entry: ExperienceRecord): Promise<void> {
    this.experienceRows.set(entry.id, clone(entry));
    return Promise.resolve();
  }

  deleteExperiences(ids: readonly string[]): Promise<number> {
    let removed = 0;
    for (const id of ids) {
      if (this.experienceRows.delete(id)) removed += 1;
    }
    return Promise.resolve(removed);
  }

  trimExperiences(maxEntries: number): Promise<void> {
    if (this.experienceRows.size <= maxEntries) return Promise.resolve();
    const sorted = [...this.experienceRows.entries()]
      .sort((a, b) => (a[1].updatedAt ?? '').localeCompare(b[1].updatedAt ?? ''));
    for (const [id] of sorted.slice(0, sorted.length - maxEntries)) this.experienceRows.delete(id);
    return Promise.resolve();
  }

  listIncidents(scopeKeyFilter: string | null): Promise<IncidentRecord[]> {
    const rows = [...this.incidentRows.values()]
      .filter((row) => scopeKeyFilter === null || toScopeKey(row.scope) === scopeKeyFilter)
      .map((row) => clone(row))
      .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
    return Promise.resolve(rows);
  }

  insertIncident(record: IncidentRecord): Promise<void> {
    if (!this.incidentRows.has(record.id)) this.incidentRows.set(record.id, clone(record));
    return Promise.resolve();
  }

  trimIncidents(limit: number): Promise<void> {
    const sorted = [...this.incidentRows.values()].sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
    const keep = new Set(sorted.slice(0, Math.max(0, limit)).map((row) => row.id));
    for (const id of [...this.incidentRows.keys()]) {
      if (!keep.has(id)) this.incidentRows.delete(id);
    }
    return Promise.resolve();
  }

  listHazards(scopeKeyFilter: string | null): Promise<HazardRecord[]> {
    const rows = [...this.hazardRows.values()]
      .filter((row) => scopeKeyFilter === null || toScopeKey(row.scope) === scopeKeyFilter)
      .map((row) => clone(row))
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt));
    return Promise.resolve(rows);
  }

  upsertHazard(record: HazardRecord): Promise<void> {
    this.hazardRows.set(record.key, clone(record));
    return Promise.resolve();
  }

  deleteHazards(keys: readonly string[]): Promise<number> {
    let removed = 0;
    for (const key of keys) {
      if (this.hazardRows.delete(key)) removed += 1;
    }
    return Promise.resolve(removed);
  }

  trimHazards(limit: number): Promise<void> {
    if (this.hazardRows.size <= limit) return Promise.resolve();
    const sorted = [...this.hazardRows.entries()].sort((a, b) => a[1].lastAt.localeCompare(b[1].lastAt));
    for (const [key] of sorted.slice(0, sorted.length - limit)) this.hazardRows.delete(key);
    return Promise.resolve();
  }

  listCandidates(scopeKeyFilter: string | null): Promise<CandidateRecord[]> {
    const rows = [...this.candidateRows.values()]
      .filter((row) => scopeKeyFilter === null || toScopeKey(row.scope) === scopeKeyFilter)
      .map((row) => clone(row))
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt));
    return Promise.resolve(rows);
  }

  upsertCandidate(record: CandidateRecord): Promise<void> {
    this.candidateRows.set(record.key, clone(record));
    return Promise.resolve();
  }

  deleteCandidates(keys: readonly string[]): Promise<number> {
    let removed = 0;
    for (const key of keys) {
      if (this.candidateRows.delete(key)) removed += 1;
    }
    return Promise.resolve(removed);
  }

  trimCandidates(limit: number): Promise<void> {
    if (this.candidateRows.size <= limit) return Promise.resolve();
    const sorted = [...this.candidateRows.entries()].sort((a, b) => a[1].lastAt.localeCompare(b[1].lastAt));
    for (const [key] of sorted.slice(0, sorted.length - limit)) this.candidateRows.delete(key);
    return Promise.resolve();
  }

  listChests(scopeKeyFilter: string): Promise<ChestRecord[]> {
    const rows = [...this.chestRows.values()]
      .filter((row) => toScopeKey(row.scope) === scopeKeyFilter)
      .map((row) => clone(row))
      .sort((a, b) => b.lastInspectedAt.localeCompare(a.lastInspectedAt));
    return Promise.resolve(rows);
  }

  listAllChests(): Promise<ChestRecord[]> {
    const rows = [...this.chestRows.values()]
      .map((row) => clone(row))
      .sort((a, b) => b.lastInspectedAt.localeCompare(a.lastInspectedAt));
    return Promise.resolve(rows);
  }

  getChest(scopeKeyValue: string, posKeyValue: string): Promise<ChestRecord | null> {
    const row = this.chestRows.get(`${scopeKeyValue}::${posKeyValue}`);
    return Promise.resolve(row ? clone(row) : null);
  }

  upsertChest(scopeKeyValue: string, record: ChestRecord): Promise<void> {
    this.chestRows.set(InMemoryRepository.chestKey(scopeKeyValue, record.pos), clone(record));
    return Promise.resolve();
  }

  deleteChest(scopeKeyValue: string, posKeyValue: string): Promise<boolean> {
    return Promise.resolve(this.chestRows.delete(`${scopeKeyValue}::${posKeyValue}`));
  }

  loadVectors(model: string): Promise<RagVectorRecord[]> {
    const rows = [...this.vectorRows.values()]
      .filter((row) => row.model === model)
      .map((row) => clone(row));
    return Promise.resolve(rows);
  }

  saveVectors(model: string, records: readonly RagVectorRecord[]): Promise<void> {
    for (const record of records) {
      this.vectorRows.set(`${model}::${record.docId}`, clone({ ...record, model }));
    }
    return Promise.resolve();
  }

  trimVectors(model: string, maxVectors: number): Promise<void> {
    const rows = [...this.vectorRows.entries()]
      .filter(([, row]) => row.model === model)
      .sort((a, b) => (a[1].updatedAt ?? '').localeCompare(b[1].updatedAt ?? ''));
    for (const [mapKey] of rows.slice(0, Math.max(0, rows.length - maxVectors))) {
      this.vectorRows.delete(mapKey);
    }
    return Promise.resolve();
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }
}

/* -------------------------------------------------------------------------- */
/* Embedding HTTP fake                                                        */
/* -------------------------------------------------------------------------- */

interface EmbedCall {
  readonly url: string;
  readonly model: string;
  readonly inputs: readonly string[];
}

type EmbedMode = 'ok' | 'reverse' | 'http500' | 'throw';

interface EmbedHttpState {
  readonly calls: EmbedCall[];
  mode?: EmbedMode;
}

function vectorForText(text: string): number[] {
  if (/(farm|crop|wheat|seed|harvest|农田|小麦|种地|粮食|补种|收割)/i.test(text)) {
    return [0.95, 0.12, 0.05, 0.02];
  }
  if (/(ore|mine|iron|cave|矿|铁)/i.test(text)) return [0.05, 0.95, 0.1, 0.02];
  if (/(home|base|house|家|基地|房子)/i.test(text)) return [0.08, 0.05, 0.96, 0.02];
  return [0.05, 0.05, 0.1, 0.95];
}

function makeResponse(ok: boolean, status: number, body: unknown): HttpResponsePort {
  return {
    ok,
    status,
    arrayBuffer: (): Promise<ArrayBuffer> => Promise.resolve(new ArrayBuffer(0)),
    text: (): Promise<string> => Promise.resolve(JSON.stringify(body)),
    json: (): Promise<unknown> => Promise.resolve(body),
  };
}

function createEmbeddingHttp(state: EmbedHttpState): HttpClientPort {
  return {
    fetch(url: string, init?: HttpRequestInit): Promise<HttpResponsePort> {
      const mode = state.mode ?? 'ok';
      const parsed: unknown = JSON.parse(init?.body ?? '{}');
      const record = isRecord(parsed) ? parsed : {};
      const rawInputs = record['input'];
      const inputs = Array.isArray(rawInputs)
        ? rawInputs.filter((item): item is string => typeof item === 'string')
        : [];
      const model = typeof record['model'] === 'string' ? record['model'] : '';
      state.calls.push({ url, model, inputs });
      if (mode === 'throw') return Promise.reject(new Error('embedding network down'));
      if (mode === 'http500') {
        return Promise.resolve(makeResponse(false, 500, { error: 'overloaded' }));
      }
      const data = inputs.map((text, index) => ({ index, embedding: vectorForText(text) }));
      if (mode === 'reverse') data.reverse();
      return Promise.resolve(makeResponse(true, 200, { data }));
    },
  };
}

function makeModuleOptions(
  repo: MemoryRepository,
  options: { readonly embedding?: EmbeddingOptions; readonly logger?: LoggerPort; readonly maxVectors?: number } = {},
): Parameters<typeof createMemoryModule>[0] {
  return {
    repository: repo,
    platform: nodePlatform,
    embedding: options.embedding ?? { mode: 'local' },
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(options.maxVectors !== undefined ? { maxVectors: options.maxVectors } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Pure RAG unit tests                                                        */
/* -------------------------------------------------------------------------- */

void test('RagEngine tokenizer, vector guards, hybrid/local ranking and boosts', async () => {
  const tokens = tokenizeForRag('村庄 农田 wheat_seeds minecraft:iron_ore');
  assert.ok(tokens.includes('wheat_seeds'));
  assert.ok(tokens.includes('wheat'));
  assert.ok(tokens.includes('seeds'));
  assert.ok(tokens.includes('村庄'));
  assert.ok(tokens.includes('村'));
  assert.ok(tokens.includes('minecraft'));
  assert.ok(tokens.includes('iron'));
  assert.ok(tokens.includes('ore'));
  assert.deepEqual(tokenizeForRag(null), []);
  assert.deepEqual(tokenizeForRag('   '), []);

  assert.deepEqual(normalizeVector([3, 4]), [0.6, 0.8]);
  assert.equal(normalizeVector([0, 0]), null);
  assert.equal(normalizeVector(['x', 1]), null);
  assert.equal(normalizeVector([1, Number.NaN]), null);
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.ok(Math.abs(cosineSimilarity([3, 4], [6, 8]) - 1) < 1e-9);
  assert.equal(cosineSimilarity([1, Number.NaN], [1, 0]), 0);
  assert.equal(cosineSimilarity('bad', [1]), 0);
  assert.equal(cosineSimilarity([0, 0], [1, 0]), 0);

  const clock = makeClock(Date.parse('2026-06-01T00:00:00.000Z'));
  const repo = new InMemoryRepository();
  const calls: EmbedCall[] = [];
  const httpState: EmbedHttpState = { calls, mode: 'reverse' };
  const rag = new RagEngine(repo, {
    hashes: nodePlatform.hashes,
    env: EMPTY_ENV,
    http: createEmbeddingHttp(httpState),
    ids: nodePlatform.ids,
    clock: clock.clock,
    embedding: { mode: 'auto', url: 'https://embed.example', model: 'model-one' },
  });
  await rag.init();

  const docs: MemoryDocument[] = [
    {
      docId: 'world:farm', domain: 'world', id: 'farm', text: 'crop_farm wheat 农田 小麦 seeds',
      scope: TEST_SCOPE, summary: '[world] farm 农田', data: { key: 'farm' },
      pos: { x: 15, y: 64, z: 12 }, updatedAt: '2026-05-31T23:50:00.000Z',
    },
    {
      docId: 'world:ore', domain: 'world', id: 'ore', text: 'iron_ore cave 矿洞 铁矿',
      scope: TEST_SCOPE, summary: '[world] cave 矿洞', data: { key: 'ore' },
      pos: { x: 120, y: 30, z: -80 }, updatedAt: '2026-05-20T00:00:00.000Z',
    },
    {
      docId: 'world:home', domain: 'world', id: 'home', text: 'home base house 家 基地',
      scope: TEST_SCOPE, summary: '[world] home 基地', data: { key: 'home' },
      updatedAt: '2026-05-31T23:55:00.000Z',
    },
    {
      docId: 'world:other', domain: 'world', id: 'other', text: 'crop_farm wheat 农田 小麦 seeds',
      scope: OTHER_SCOPE, summary: '[world] other farm', data: { key: 'other' },
      pos: { x: 16, y: 64, z: 12 }, updatedAt: '2026-05-31T23:50:00.000Z',
    },
  ];
  const indexed = await rag.indexDocuments(docs);
  assert.equal(indexed.indexed, 4);
  assert.equal(indexed.mode, 'hybrid');
  assert.equal(calls.length, 1);
  assert.equal(at(calls, 0).model, 'model-one');
  assert.equal(at(calls, 0).inputs.length, 4);
  assert.equal((await repo.loadVectors('model-one')).length, 4);

  const semantic = await rag.search(docs, {
    query: '种地 粮食', scope: TEST_SCOPE, position: { x: 15, y: 64, z: 12 }, limit: 5,
  });
  assert.equal(semantic.mode, 'hybrid');
  assert.equal(semantic.totalCandidates, 3);
  assert.equal(at(semantic.hits, 0).docId, 'world:farm');
  assert.ok(at(semantic.hits, 0).vectorScore > 0.9);
  assert.equal(semantic.hits.some((hit) => hit.docId === 'world:other'), false);

  const local = await rag.search(docs, {
    query: 'wheat 农田', scope: TEST_SCOPE, useRemote: false, position: { x: 15, y: 64, z: 12 },
  });
  assert.equal(local.mode, 'local_bm25');
  assert.equal(at(local.hits, 0).docId, 'world:farm');

  const near: MemoryDocument = {
    docId: 'near', domain: 'world', id: 'near', text: 'storage_cache nearby stash',
    scope: TEST_SCOPE, summary: 'near', data: {}, pos: { x: 5, y: 64, z: 5 },
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const far: MemoryDocument = {
    docId: 'far', domain: 'world', id: 'far', text: 'storage_cache nearby stash',
    scope: TEST_SCOPE, summary: 'far', data: {}, pos: { x: 200, y: 64, z: 200 },
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const spatial = await rag.search([far, near], {
    query: 'storage_cache', scope: TEST_SCOPE, position: { x: 0, y: 64, z: 0 }, useRemote: false,
  });
  assert.equal(at(spatial.hits, 0).docId, 'near');
  assert.equal(at(spatial.hits, 0).distance, Math.round(Math.hypot(5, 0, 5) * 10) / 10);
  assert.ok(at(spatial.hits, 0).score > at(spatial.hits, 1).score);
  const invalidPosition = await rag.search([near], {
    query: 'storage_cache', scope: TEST_SCOPE, position: { x: Number.NaN, y: 64, z: 0 }, useRemote: false,
  });
  assert.equal(at(invalidPosition.hits, 0).distance, null);

  const oldDoc: MemoryDocument = {
    docId: 'old', domain: 'world', id: 'old', text: 'recency_token old entry',
    scope: TEST_SCOPE, summary: 'old', data: {}, updatedAt: '2020-01-01T00:00:00.000Z',
  };
  const newDoc: MemoryDocument = {
    docId: 'new', domain: 'world', id: 'new', text: 'recency_token old entry',
    scope: TEST_SCOPE, summary: 'new', data: {}, updatedAt: clock.clock.nowIso(),
  };
  const recency = await rag.search([oldDoc, newDoc], {
    query: 'recency_token', scope: TEST_SCOPE, useRemote: false,
  });
  assert.equal(at(recency.hits, 0).docId, 'new');
  assert.ok(at(recency.hits, 0).score > at(recency.hits, 1).score);

  const scopeA: MemoryDocument = { ...newDoc, docId: 'scope:a', id: 'a', scope: TEST_SCOPE };
  const scopeB: MemoryDocument = { ...newDoc, docId: 'scope:b', id: 'b', scope: OTHER_SCOPE };
  const scoped = await rag.search([scopeB, scopeA], {
    query: 'recency_token', scope: TEST_SCOPE, allScopes: true, useRemote: false,
  });
  assert.equal(at(scoped.hits, 0).docId, 'scope:a');
  assert.ok(at(scoped.hits, 0).score > at(scoped.hits, 1).score);
  const filteredScope = await rag.search([scopeB, scopeA], {
    query: 'recency_token', scope: TEST_SCOPE, useRemote: false,
  });
  assert.deepEqual(filteredScope.hits.map((hit) => hit.docId), ['scope:a']);

  const noMatch = await rag.search(docs, { query: 'zzzzzz', scope: TEST_SCOPE, useRemote: false });
  assert.equal(noMatch.hits.length, 0);
  const emptyQuery = await rag.search(docs, { query: '', scope: TEST_SCOPE });
  assert.equal(emptyQuery.mode, 'recent');
  assert.equal(at(emptyQuery.hits, 0).docId, 'world:home');
  assert.equal(emptyQuery.hits.every((hit) => hit.score === 1), true);

  // Hybrid blend: a semantic-only hit outranks a lexical-only hit with an
  // orthogonal/fallback embedding.
  const docLex: MemoryDocument = {
    docId: 'docLex', domain: 'world', id: 'docLex', text: 'farm_target lexical only',
    scope: TEST_SCOPE, summary: 'lex', data: {}, embedding: [0, 0, 0, 1],
    updatedAt: '2026-05-31T00:00:00.000Z',
  };
  const docVec: MemoryDocument = {
    docId: 'docVec', domain: 'world', id: 'docVec', text: 'nothing_related_tokens',
    scope: TEST_SCOPE, summary: 'vec', data: {}, embedding: normalizeVector([0.95, 0.12, 0.05, 0.02]),
    updatedAt: '2026-05-31T00:00:00.000Z',
  };
  const callsBeforeHybrid = calls.length;
  const hybrid = await rag.search([docLex, docVec], { query: 'farm_target', scope: TEST_SCOPE });
  assert.equal(hybrid.mode, 'hybrid');
  assert.equal(hybrid.hits.length, 2);
  assert.equal(at(hybrid.hits, 0).docId, 'docVec');
  assert.ok(at(hybrid.hits, 0).vectorScore > 0.9);
  assert.ok(at(hybrid.hits, 1).lexicalScore > 0.5);
  assert.equal(calls.length, callsBeforeHybrid + 1, 'only the query is embedded for pre-embedded docs');
});

void test('RagEngine persists/reloads vectors, isolates models, trims, dedupes and degrades', async () => {
  const clock = makeClock(Date.parse('2026-06-02T00:00:00.000Z'));
  const repo = new InMemoryRepository();
  const docs: MemoryDocument[] = [
    {
      docId: 'world:farm', domain: 'world', id: 'farm', text: 'crop_farm wheat 农田 小麦 seeds',
      scope: TEST_SCOPE, summary: '[world] farm', data: { key: 'farm' }, updatedAt: clock.clock.nowIso(),
    },
    {
      docId: 'world:ore', domain: 'world', id: 'ore', text: 'iron_ore cave 矿洞 铁矿',
      scope: TEST_SCOPE, summary: '[world] ore', data: { key: 'ore' }, updatedAt: clock.clock.nowIso(),
    },
  ];
  const callsA: EmbedCall[] = [];
  const httpA: EmbedHttpState = { calls: callsA };
  const ragA = new RagEngine(repo, {
    hashes: nodePlatform.hashes, env: EMPTY_ENV, http: createEmbeddingHttp(httpA),
    ids: nodePlatform.ids, clock: clock.clock,
    embedding: { mode: 'auto', url: 'https://embed.test/v1', model: 'model-a' },
  });
  await ragA.init();
  assert.equal((await ragA.indexDocuments(docs)).indexed, 2);
  assert.equal(callsA.length, 1);
  assert.equal(at(callsA, 0).model, 'model-a');
  const searchA = await ragA.search(docs, { query: '种地 粮食', scope: TEST_SCOPE });
  assert.equal(searchA.mode, 'hybrid');
  assert.equal(callsA.length, 2);

  // Reload from repository: cached vectors must prevent doc re-embedding.
  const callsA2: EmbedCall[] = [];
  const ragA2 = new RagEngine(repo, {
    hashes: nodePlatform.hashes, env: EMPTY_ENV, http: createEmbeddingHttp({ calls: callsA2 }),
    ids: nodePlatform.ids, clock: clock.clock,
    embedding: { mode: 'auto', url: 'https://embed.test/v1', model: 'model-a' },
  });
  await ragA2.init();
  assert.equal(ragA2.stats().cachedVectors, 2);
  const reloadedSearch = await ragA2.search(docs, { query: '收割粮食', scope: TEST_SCOPE });
  assert.equal(reloadedSearch.mode, 'hybrid');
  assert.equal(callsA2.length, 1);
  assert.deepEqual(at(callsA2, 0).inputs, ['收割粮食']);
  assert.ok(reloadedSearch.hits.length >= 1);
  assert.ok(at(reloadedSearch.hits, 0).vectorScore > 0.5);
  await ragA2.search(docs, { query: '收割粮食', scope: TEST_SCOPE });
  assert.equal(callsA2.length, 1, 'query embeddings are cached');

  // Text change -> hash mismatch -> re-embed and overwrite persisted vector.
  const baseFarm = docs[0];
  assert.ok(baseFarm !== undefined);
  const updatedFarm: MemoryDocument = { ...baseFarm, text: 'crop_farm wheat 农田 小麦 seeds updated' };
  const reindexed = await ragA2.indexDocuments([updatedFarm]);
  assert.equal(reindexed.indexed, 1);
  assert.equal(callsA2.length, 2);
  const stored = (await repo.loadVectors('model-a')).find((row) => row.docId === 'world:farm');
  assert.equal(stored?.hash, hashText(updatedFarm.text, nodePlatform.hashes));

  // Different model never reuses another model's cache.
  const callsB: EmbedCall[] = [];
  const ragB = new RagEngine(repo, {
    hashes: nodePlatform.hashes, env: EMPTY_ENV, http: createEmbeddingHttp({ calls: callsB }),
    ids: nodePlatform.ids, clock: clock.clock,
    embedding: { mode: 'auto', url: 'https://embed.test/v1', model: 'model-b' },
  });
  await ragB.init();
  assert.equal(ragB.stats().cachedVectors, 0);
  const searchB = await ragB.search(docs, { query: '种地 粮食', scope: TEST_SCOPE });
  assert.equal(searchB.mode, 'hybrid');
  assert.equal(callsB.length, 2);
  assert.equal(at(callsB, 0).model, 'model-b');
  assert.equal(at(callsB, 0).inputs.length, 2);
  assert.equal((await repo.loadVectors('model-b')).length, 2);
  assert.equal(ragB.embeddingModel, 'model-b');
  const ragA3 = new RagEngine(repo, {
    hashes: nodePlatform.hashes, env: EMPTY_ENV, http: createEmbeddingHttp({ calls: [] }),
    ids: nodePlatform.ids, clock: clock.clock,
    embedding: { mode: 'auto', url: 'https://embed.test/v1', model: 'model-a' },
  });
  await ragA3.init();
  assert.equal(ragA3.stats().cachedVectors, 2);

  // Remote HTTP failure throws -> local BM25 only, no extra query embedding.
  const logger = new RecordingLogger();
  const callsFail: EmbedCall[] = [];
  const failState: EmbedHttpState = { calls: callsFail, mode: 'http500' };
  const ragFail = new RagEngine(repo, {
    hashes: nodePlatform.hashes, env: EMPTY_ENV, http: createEmbeddingHttp(failState),
    ids: nodePlatform.ids, clock: clock.clock, logger,
    embedding: { mode: 'auto', url: 'https://embed.test/v1', model: 'model-fail' },
  });
  await ragFail.init();
  const failedSearch = await ragFail.search(docs, { query: 'wheat', scope: TEST_SCOPE });
  assert.equal(failedSearch.mode, 'local_bm25');
  assert.ok(failedSearch.hits.length >= 1);
  assert.equal(callsFail.length, 1);
  assert.equal((await repo.loadVectors('model-fail')).length, 0);
  assert.ok(logger.entries.some((entry) => entry.level === 'debug' && entry.message.includes('HTTP 500')));
  failState.mode = 'throw';
  assert.equal(await ragFail.embedTexts(['x']), null);
  assert.ok(logger.entries.some((entry) => entry.message.includes('embedding network down')));
  const failedAgain = await ragFail.search(docs, { query: 'wheat', scope: TEST_SCOPE });
  assert.equal(failedAgain.mode, 'local_bm25');
  assert.ok(failedAgain.hits.length >= 1);

  // Concurrent background/foreground indexing embeds each document once.
  const callsBg: EmbedCall[] = [];
  const ragBg = new RagEngine(new InMemoryRepository(), {
    hashes: nodePlatform.hashes, env: EMPTY_ENV, http: createEmbeddingHttp({ calls: callsBg }),
    ids: nodePlatform.ids, clock: clock.clock,
    embedding: { mode: 'auto', url: 'https://embed.test/v1', model: 'model-bg' },
  });
  await ragBg.init();
  const [bg1, bg2] = await Promise.all([
    ragBg.indexDocuments(docs, { background: true }),
    ragBg.indexDocuments(docs, { background: true }),
  ]);
  assert.equal(bg1.pending, 2);
  assert.equal(bg2.pending, 2);
  await ragBg.flushPending();
  assert.equal(ragBg.stats().pendingJobs, 0);
  assert.equal(callsBg.length, 1);
  assert.equal(ragBg.stats().cachedVectors, 2);

  const callsFg: EmbedCall[] = [];
  const ragFg = new RagEngine(new InMemoryRepository(), {
    hashes: nodePlatform.hashes, env: EMPTY_ENV, http: createEmbeddingHttp({ calls: callsFg }),
    ids: nodePlatform.ids, clock: clock.clock,
    embedding: { mode: 'auto', url: 'https://embed.test/v1', model: 'model-fg' },
  });
  await ragFg.init();
  const [fg1, fg2] = await Promise.all([ragFg.indexDocuments(docs), ragFg.indexDocuments(docs)]);
  assert.equal(fg1.indexed + fg2.indexed, 2);
  assert.equal(callsFg.length, 1);

  const callsQuery: EmbedCall[] = [];
  const ragQuery = new RagEngine(new InMemoryRepository(), {
    hashes: nodePlatform.hashes, env: EMPTY_ENV, http: createEmbeddingHttp({ calls: callsQuery }),
    ids: nodePlatform.ids, clock: clock.clock,
    embedding: { mode: 'auto', url: 'https://embed.test/v1', model: 'model-q' },
  });
  await ragQuery.init();
  const [q1, q2] = await Promise.all([ragQuery.embedQuery('种地 粮食'), ragQuery.embedQuery('种地 粮食')]);
  assert.ok(q1 !== null && q2 !== null);
  assert.deepEqual(q1, q2);
  assert.equal(callsQuery.length, 1);

  // Vector cache trimming (maxVectors lower bound is 100).
  const trimRepo = new InMemoryRepository();
  const trimDocs: MemoryDocument[] = Array.from({ length: 105 }, (_, index) => ({
    docId: `trim:${String(index)}`,
    domain: 'world',
    id: `trim-${String(index)}`,
    text: `trim_cache token document ${String(index)}`,
    scope: TEST_SCOPE,
    summary: `trim ${String(index)}`,
    data: {},
    updatedAt: clock.clock.nowIso(),
  }));
  const callsTrim: EmbedCall[] = [];
  const ragTrim = new RagEngine(trimRepo, {
    hashes: nodePlatform.hashes, env: EMPTY_ENV, http: createEmbeddingHttp({ calls: callsTrim }),
    ids: nodePlatform.ids, clock: clock.clock, maxVectors: 100,
    embedding: { mode: 'auto', url: 'https://embed.test/v1', model: 'model-trim' },
  });
  await ragTrim.init();
  const trimResult = await ragTrim.indexDocuments(trimDocs);
  assert.equal(trimResult.indexed, 105);
  assert.equal(ragTrim.stats().cachedVectors, 100);
  assert.equal((await trimRepo.loadVectors('model-trim')).length, 100);
  const callsTrimReload: EmbedCall[] = [];
  const ragTrimReload = new RagEngine(trimRepo, {
    hashes: nodePlatform.hashes, env: EMPTY_ENV, http: createEmbeddingHttp({ calls: callsTrimReload }),
    ids: nodePlatform.ids, clock: clock.clock, maxVectors: 100,
    embedding: { mode: 'auto', url: 'https://embed.test/v1', model: 'model-trim' },
  });
  await ragTrimReload.init();
  assert.equal(ragTrimReload.stats().cachedVectors, 100);
});

void test('MemoryHub contextHints/contextPack/directiveHints and handle actions', async () => {
  const repo = new InMemoryRepository();
  const memory = await createMemoryHub(makeModuleOptions(repo, { embedding: { mode: 'local' } }));
  try {
    await memory.world.remember({
      scope: TEST_SCOPE, key: 'main_farm', category: 'structure',
      value: { preset: 'crop_farm' }, note: '基地东侧小麦农田，水源充足 wheat seeds', pos: { x: 14, y: 64, z: 12 },
    });
    await memory.world.remember({
      scope: TEST_SCOPE, key: 'iron_cave', category: 'resource',
      value: { ore: 'iron_ore' }, note: '北面山谷露头铁矿', pos: { x: 10, y: 58, z: -40 },
    });
    await memory.world.remember({
      scope: OTHER_SCOPE, key: 'shared_farm', category: 'structure',
      value: { preset: 'crop_farm' }, note: 'crop_farm wheat 农田 小麦 seeds otherscope_unique_marker',
      pos: { x: 2, y: 64, z: 12 },
    });
    await memory.chests.record({
      serverKey: TEST_SCOPE.serverKey, dimension: TEST_SCOPE.dimension,
      pos: { x: 15, y: 64, z: 12 }, block: 'chest', title: '农田工具箱',
      items: [{ name: 'wheat_seeds', count: 32 }, { name: 'wheat', count: 18 }],
    });
    await memory.chests.record({
      serverKey: TEST_SCOPE.serverKey, dimension: TEST_SCOPE.dimension,
      pos: { x: 220, y: 64, z: 220 }, block: 'chest', title: '远方仓库',
      items: [{ name: 'wheat_seeds', count: 32 }],
    });
    const recorded = await memory.experience.record({
      scope: TEST_SCOPE, task: '维护基地小麦农田',
      summary: '收割成熟小麦后立刻补种 wheat_seeds，避免踩踏耕地',
      lessons: ['收割后立即补种 wheat_seeds', '不要在耕地上跳跃'],
      tags: ['farm', 'wheat', '农田', '小麦'], tools: ['mc_nav_action'], outcome: 'completed',
    });
    assert.ok(recorded !== null);
    await memory.incidents.observeChat(
      { text: 'AgentBot walked into a cactus' },
      { username: 'AgentBot', scope: TEST_SCOPE, position: { x: 12, y: 64, z: 14 } },
    );

    const hints = await memory.contextHints({
      query: '小麦 农田 wheat_seeds', scope: TEST_SCOPE, position: { x: 13, y: 64, z: 12 }, audience: 'worker',
    });
    assert.equal(hints.ok, true);
    assert.equal(hints.action, 'context_hints');
    assert.equal(hints.audience, 'worker');
    assert.equal(hints.count, hints.hints.length);
    assert.ok(hints.hints.length >= 3);
    const domains = new Set(hints.hints.map((hint) => hint.domain));
    assert.ok(domains.has('world'));
    assert.ok(domains.has('chests'));
    assert.ok(domains.has('experience'));
    for (const hint of hints.hints) {
      assert.equal(typeof hint.id, 'string');
      assert.equal(typeof hint.summary, 'string');
      assert.ok(Number.isFinite(hint.score));
      assert.equal(hint.scope.serverKey, TEST_SCOPE.serverKey);
      assert.ok(hint.updatedAt === null || typeof hint.updatedAt === 'string');
    }
    assert.match(hints.contextBlock, /1\./);
    const chatHints = await memory.contextHints({ query: 'cactus 危险', domains: ['incidents'], scope: TEST_SCOPE, audience: 'chat' });
    assert.equal(chatHints.audience, 'chat');
    assert.ok(chatHints.hints.some((hint) => hint.domain === 'incidents'));
    assert.ok(chatHints.hints.length <= 4);

    const scopedOnly = await memory.search({ query: 'otherscope_unique_marker', scope: TEST_SCOPE });
    assert.equal(scopedOnly.count, 0);
    const allScopes = await memory.search({
      query: 'otherscope_unique_marker', scope: TEST_SCOPE, allScopes: true,
    });
    assert.equal(allScopes.count, 1);
    assert.equal(at(allScopes.hits, 0).scope.serverKey, OTHER_SCOPE.serverKey);

    const pack = await memory.contextPack({ query: '小麦 农田 wheat_seeds', scope: TEST_SCOPE, limit: 10 });
    assert.equal(pack.ok, true);
    assert.ok(pack.grouped.world.length >= 1);
    assert.ok(pack.grouped.chests.length >= 1);
    assert.ok(pack.grouped.experience.length >= 1);
    assert.ok(pack.contextBlock.length > 0);

    const directive = await memory.directiveHints({ scope: TEST_SCOPE, query: '农田 小麦 补种' });
    assert.equal(typeof directive.context, 'string');
    assert.ok(directive.context.length > 0);
    assert.ok(Array.isArray(directive.experiences));
    assert.ok(directive.experiences.length >= 1);

    const handledHints = await memory.handle(
      { action: 'context_hints', query: 'wheat 农田', audience: 'chat' },
      TEST_SCOPE,
    );
    assert.ok(isRecord(handledHints));
    assert.equal(handledHints['action'], 'context_hints');
    assert.equal(handledHints['audience'], 'chat');
    assert.ok(Array.isArray(handledHints['hints']));
    const handledRisk = await memory.handle(
      { action: 'search', query: 'cactus 危险', domains: ['incidents'] },
      TEST_SCOPE,
    );
    assert.ok(isRecord(handledRisk));
    assert.equal(handledRisk['ok'], true);
    const handledPack = await memory.handle({ action: 'context_pack', query: '小麦 农田' }, TEST_SCOPE);
    assert.ok(isRecord(handledPack));
    assert.equal(handledPack['action'], 'context_pack');

    const stats = await memory.stats({ scope: TEST_SCOPE });
    assert.equal(stats.domains.world.entries, 2);
    assert.equal(stats.domains.chests.containers, 2);
    assert.equal(stats.domains.experience.entries, 1);
    assert.ok(stats.domains.incidents.incidents >= 1);
    assert.ok(stats.domains.incidents.hazards >= 1);
    assert.ok(stats.episodes.entries >= 1);
    assert.equal(stats.rag.mode, 'local_bm25');
    assert.equal(stats.rag.source, 'postgres');
    const reindexed = await memory.reindex({ scope: TEST_SCOPE });
    assert.equal(reindexed.ok, true);
    assert.equal(reindexed.indexed, 0);
    assert.ok(reindexed.total >= 5);
    assert.equal(reindexed.rag.mode, 'local_bm25');
  } finally {
    await memory.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* Perception sink + memory context provider unit tests                       */
/* -------------------------------------------------------------------------- */

function makeSignal(scope: WorldSignalScope, payload: JsonRecord, id: string, at = BASE): WorldSignal {
  return {
    id, kind: 'test', source: 'adapter-mod', at, seq: 1, scope, confidence: 0.9, payload,
  };
}

interface PassiveEventInput {
  readonly id: string;
  readonly type: PassiveMemoryEventType;
  readonly summary: string;
  readonly scope?: WorldSignalScope;
  readonly payload?: JsonRecord;
  readonly ownership?: OwnershipEvidence;
  readonly placeIds?: readonly string[];
  readonly actorRole?: PassiveMemoryEvent['actorRole'];
  readonly seq?: number;
  readonly at?: number;
}

function makePassiveEvent(input: PassiveEventInput): PassiveMemoryEvent {
  const scope = input.scope ?? TEST_SCOPE;
  const at = input.at ?? BASE;
  return {
    id: input.id,
    type: input.type,
    at,
    seq: input.seq ?? 1,
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    summary: input.summary,
    ...(input.actorRole !== undefined ? { actorRole: input.actorRole } : {}),
    signal: makeSignal(scope, input.payload ?? { summary: input.summary }, `signal:${input.id}`, at),
    ...(input.ownership !== undefined ? { ownership: input.ownership } : {}),
    ...(input.placeIds !== undefined ? { placeIds: input.placeIds } : {}),
  };
}

interface OwnershipInput {
  readonly id: string;
  readonly action: string;
  readonly blockName?: string;
  readonly position?: { readonly x: number; readonly y: number; readonly z: number };
  readonly actorRole?: OwnershipEvidence['actorRole'];
  readonly actorName?: string;
  readonly affiliation?: Affiliation;
  readonly placeId?: string;
}

function makeOwnership(input: OwnershipInput): OwnershipEvidence {
  return {
    id: input.id,
    at: BASE,
    source: 'adapter-mod',
    action: input.action,
    actorRole: input.actorRole ?? 'owner',
    actorName: input.actorName ?? 'Alice',
    confidence: 0.9,
    ...(input.blockName !== undefined ? { blockName: input.blockName } : {}),
    ...(input.position !== undefined ? { position: input.position } : {}),
    ...(input.affiliation !== undefined ? { affiliation: input.affiliation } : {}),
    ...(input.placeId !== undefined ? { placeId: input.placeId } : {}),
  };
}

void test('PerceptionMemorySink persists home/experience facts, dedupes and propagates failures', async () => {
  const repo = new InMemoryRepository();
  const memory = await createMemoryModule(makeModuleOptions(repo, { embedding: { mode: 'local' } }));
  const logger = new RecordingLogger();
  const sink = createPerceptionMemorySink({ memory, logger });
  try {
    const furnacePos = { x: 5, y: 64, z: -2 };
    const placeEvent = makePassiveEvent({
      id: 'ev:place:1',
      type: 'ownership-evidence',
      summary: 'owner(Alice) placed minecraft:furnace at 5,64,-2',
      actorRole: 'owner',
      payload: {
        type: 'block_placed', position: furnacePos,
        block: { id: 'minecraft:furnace' }, player: { name: 'Alice' },
      },
      ownership: makeOwnership({
        id: 'evidence:place:1', action: 'place', blockName: 'minecraft:furnace', position: furnacePos,
      }),
    });
    await sink.write([placeEvent]);
    let episodes = await memory.episodes.list({ scope: TEST_SCOPE, limit: 50 });
    assert.equal(episodes.count, 1);
    const firstEpisode = episodes.episodes[0];
    assert.ok(firstEpisode !== undefined);
    assert.equal(firstEpisode.kind, 'perception');
    assert.equal(firstEpisode.source, 'perception');
    assert.equal(firstEpisode.tool, 'perception');
    assert.equal(firstEpisode.outcome, 'observed');
    assert.match(firstEpisode.id, /evidence:place:1/);
    assert.equal(firstEpisode['memoryEventType'], 'ownership-evidence');
    const placements = await memory.world.findPlacements({ scope: TEST_SCOPE, names: ['minecraft:furnace'] });
    assert.equal(placements.length, 1);
    assert.deepEqual(at(placements, 0).pos, furnacePos);
    assert.match(at(placements, 0).note ?? '', /placed minecraft:furnace/);

    // Duplicate event id and duplicate ownership evidence id are both skipped.
    await sink.write([placeEvent]);
    await sink.write([{ ...placeEvent, id: 'ev:place:1:retry' }]);
    episodes = await memory.episodes.list({ scope: TEST_SCOPE, limit: 50 });
    assert.equal(episodes.count, 1);
    assert.equal((await memory.world.findPlacements({ scope: TEST_SCOPE, names: ['minecraft:furnace'] })).length, 1);

    const ownershipChange = makePassiveEvent({
      id: 'ev:ownership:home',
      type: 'place-ownership-changed',
      summary: 'place home (Home) affiliation discovered -> owner',
      placeIds: ['home'],
      actorRole: 'owner',
      ownership: makeOwnership({
        id: 'evidence:place:1', action: 'place', blockName: 'minecraft:furnace',
        position: furnacePos, affiliation: 'owner', placeId: 'home',
      }),
    });
    await sink.write([ownershipChange]);
    const placeFact = await memory.world.recall({ scope: TEST_SCOPE, key: 'perception:place:home' });
    assert.equal(placeFact.count, 1);
    const placeEntry = at(placeFact.entries, 0);
    assert.equal(placeEntry.category, 'place_ownership');
    const placeValue = placeEntry.value;
    assert.ok(isRecord(placeValue));
    assert.equal(placeValue['placeId'], 'home');
    assert.equal(placeValue['affiliation'], 'owner');

    const deathEvent = makePassiveEvent({
      id: 'ev:death:1',
      type: 'death',
      summary: 'owner(Alice) died at 7,64,7',
      actorRole: 'owner',
      payload: { position: { x: 7, y: 64, z: 7 }, player: { name: 'Alice' } },
    });
    await sink.write([deathEvent]);
    const recent = await memory.incidents.recent({ scope: TEST_SCOPE });
    assert.ok(recent.incidents.some((incident) => incident.type === 'death' && incident.position?.x === 7));

    const craftedEvent = makePassiveEvent({
      id: 'ev:crafted:1',
      type: 'crafted',
      summary: 'owner(Alice) crafted minecraft:iron_pickaxe x1',
      actorRole: 'owner',
      payload: {
        item: { id: 'minecraft:iron_pickaxe', count: 1 },
        position: { x: 5, y: 64, z: 5 },
        player: { name: 'Alice' },
      },
    });
    await sink.write([craftedEvent]);
    const afterCraft = await memory.episodes.list({ scope: TEST_SCOPE, limit: 50 });
    assert.equal(afterCraft.count, 4);
    assert.ok(afterCraft.episodes.some((episode) => episode.target === 'minecraft:iron_pickaxe'));

    const containerEvent = makePassiveEvent({
      id: 'ev:container:1',
      type: 'container-opened',
      summary: 'owner(Alice) opened minecraft:chest at 16,64,10',
      actorRole: 'owner',
      payload: {
        block: { id: 'minecraft:chest' },
        position: { x: 16.2, y: 64, z: 10.8 },
        player: { name: 'Alice' },
      },
    });
    await sink.write([containerEvent]);
    const containerFact = await memory.world.recall({ scope: TEST_SCOPE, key: 'perception:container:16,64,10' });
    assert.equal(containerFact.count, 1);
    const containerValue = at(containerFact.entries, 0).value;
    assert.ok(isRecord(containerValue));
    assert.equal(containerValue['blockName'], 'minecraft:chest');

    const joinEvent = makePassiveEvent({
      id: 'ev:join:1', type: 'player-joined', summary: 'owner(Alice) joined the game',
      actorRole: 'owner', payload: { player: { name: 'Alice' } },
    });
    const dimensionEvent = makePassiveEvent({
      id: 'ev:dim:1', type: 'dimension-changed', summary: 'owner(Alice) changed dimension to minecraft:the_nether',
      actorRole: 'owner', payload: { dimension: 'minecraft:the_nether', position: { x: 0, y: 70, z: 0 }, player: { name: 'Alice' } },
    });
    await sink.write([joinEvent, dimensionEvent]);
    episodes = await memory.episodes.list({ scope: TEST_SCOPE, limit: 50 });
    assert.equal(episodes.count, 7);
    assert.ok(episodes.episodes.some((episode) => episode.id.includes('player-joined')));
    assert.ok(episodes.episodes.some((episode) => episode.id.includes('dimension-changed')));

    const breakEvent = makePassiveEvent({
      id: 'ev:break:1', type: 'ownership-evidence', summary: 'owner(Alice) broke minecraft:furnace at 5,64,-2',
      actorRole: 'owner',
      payload: { block: { id: 'minecraft:furnace' }, position: furnacePos, player: { name: 'Alice' } },
      ownership: makeOwnership({
        id: 'evidence:break:1', action: 'break', blockName: 'minecraft:furnace', position: furnacePos,
      }),
    });
    await sink.write([breakEvent]);
    assert.equal((await memory.world.findPlacements({ scope: TEST_SCOPE, names: ['minecraft:furnace'] })).length, 0);
    episodes = await memory.episodes.list({ scope: TEST_SCOPE, limit: 50 });
    assert.equal(episodes.count, 8);
  } finally {
    await memory.dispose();
  }

  // Failure propagation and retry idempotency with a minimal backend.
  const state = { failWorld: true, placements: 0, remembers: 0, episodeIds: [] as string[] };
  const backend: PerceptionMemoryBackend = {
    world: {
      rememberPlacement: (): Promise<unknown> => {
        if (state.failWorld) return Promise.reject(new Error('disk full'));
        state.placements += 1;
        return Promise.resolve({ ok: true });
      },
      remember: (): Promise<unknown> => {
        if (state.failWorld) return Promise.reject(new Error('disk full'));
        state.remembers += 1;
        return Promise.resolve({ ok: true });
      },
    },
    episodes: {
      append: (row): Promise<unknown> => {
        state.episodeIds.push(row.id ?? '');
        return Promise.resolve({ id: row.id ?? null });
      },
    },
  };
  const failureLogger = new RecordingLogger();
  const failingSink: MemorySinkPort = createPerceptionMemorySink({ memory: backend, logger: failureLogger });
  const retryEvent = makePassiveEvent({
    id: 'ev:retry:1', type: 'ownership-evidence', summary: 'owner(Alice) placed minecraft:torch',
    payload: { block: { id: 'minecraft:torch' }, position: { x: 1, y: 64, z: 1 }, player: { name: 'Alice' } },
    ownership: makeOwnership({ id: 'evidence:retry:1', action: 'place', blockName: 'minecraft:torch', position: { x: 1, y: 64, z: 1 } }),
  });
  await assert.rejects(async () => { await failingSink.write([retryEvent]); }, /disk full/);
  assert.equal(state.placements, 0);
  assert.equal(state.episodeIds.length, 1);
  assert.ok(failureLogger.entries.some((entry) => entry.level === 'warn' && entry.message.includes('disk full')));
  state.failWorld = false;
  await failingSink.write([retryEvent]);
  assert.equal(state.placements, 1);
  assert.equal(state.episodeIds.length, 2);
  await failingSink.write([retryEvent]);
  assert.equal(state.placements, 1, 'duplicate delivery is skipped after success');
  assert.equal(state.episodeIds.length, 2);

  // Partial batch failure: already-succeeded events are not replayed on retry.
  const batchState = { failX: true, placements: 0, episodes: 0 };
  const batchBackend: PerceptionMemoryBackend = {
    world: {
      rememberPlacement: (options): Promise<unknown> => {
        const pos = isRecord(options?.pos) ? options.pos : null;
        if (batchState.failX && pos !== null && Number(pos['x']) === 6) {
          return Promise.reject(new Error('partial failure'));
        }
        batchState.placements += 1;
        return Promise.resolve({ ok: true });
      },
      remember: (): Promise<unknown> => Promise.resolve({ ok: true }),
    },
    episodes: {
      append: (): Promise<unknown> => {
        batchState.episodes += 1;
        return Promise.resolve({ ok: true });
      },
    },
  };
  const batchSink = createPerceptionMemorySink({ memory: batchBackend });
  const eventA = makePassiveEvent({
    id: 'ev:batch:a', type: 'ownership-evidence', summary: 'placed stone',
    payload: { block: { id: 'minecraft:stone' }, position: { x: 5, y: 64, z: 5 } },
    ownership: makeOwnership({ id: 'evidence:batch:a', action: 'place', blockName: 'minecraft:stone', position: { x: 5, y: 64, z: 5 } }),
  });
  const eventB = makePassiveEvent({
    id: 'ev:batch:b', type: 'ownership-evidence', summary: 'placed dirt',
    payload: { block: { id: 'minecraft:dirt' }, position: { x: 6, y: 64, z: 5 } },
    ownership: makeOwnership({ id: 'evidence:batch:b', action: 'place', blockName: 'minecraft:dirt', position: { x: 6, y: 64, z: 5 } }),
  });
  await assert.rejects(async () => { await batchSink.write([eventA, eventB]); }, /partial failure/);
  assert.equal(batchState.placements, 1);
  assert.equal(batchState.episodes, 2);
  batchState.failX = false;
  await batchSink.write([eventA, eventB]);
  assert.equal(batchState.placements, 2);
  assert.equal(batchState.episodes, 3);

  let deaths = 0;
  const overrideSink = createPerceptionMemorySink({
    incidentMemory: {
      recordDeath: (): Promise<unknown> => {
        deaths += 1;
        return Promise.resolve({ ok: true });
      },
    },
  });
  await overrideSink.write([makePassiveEvent({
    id: 'ev:death:override', type: 'death', summary: 'died', payload: { position: { x: 1, y: 64, z: 1 } },
  })]);
  assert.equal(deaths, 1);
  const noopSink = createPerceptionMemorySink({});
  await noopSink.write([retryEvent]);
});

interface FakeMemorySourceState {
  readonly hits: readonly JsonRecord[];
  readonly searchCalls: MemoryContextSearchOptions[];
  readonly directiveCalls: MemoryContextDirectiveOptions[];
  directiveContext: string;
  failSearch: boolean;
  failDirective: boolean;
  rawResult?: unknown;
}

function createFakeMemorySource(state: FakeMemorySourceState): MemoryContextSource {
  return {
    search: (options?: MemoryContextSearchOptions): Promise<unknown> => {
      state.searchCalls.push(options ?? {});
      if (state.failSearch) return Promise.reject(new Error('memory offline'));
      if (state.rawResult !== undefined) return Promise.resolve(state.rawResult);
      return Promise.resolve({ ok: true, mode: 'hybrid', hits: state.hits });
    },
    directiveHints: (options?: MemoryContextDirectiveOptions): Promise<unknown> => {
      state.directiveCalls.push(options ?? {});
      if (state.failDirective) return Promise.reject(new Error('directive failed'));
      return Promise.resolve({
        experiences: [{ id: 'exp-1', task: '维护农田' }],
        context: state.directiveContext,
      });
    },
  };
}

void test('MemoryContextProvider projects audience-aware, budgeted hints and isolates failures', async () => {
  const longSuffix = ' 细节'.repeat(60);
  const hits: JsonRecord[] = [
    {
      docId: 'world:farm', domain: 'world', id: 'farm',
      summary: `[world/structure] main_farm @(14,64,12): 基地东侧小麦农田，水源充足${longSuffix}`,
      score: 0.92, lexicalScore: 0.8, vectorScore: 0.9, pos: { x: 14, y: 64, z: 12 },
      distance: 3.2, updatedAt: '2026-05-31T20:00:00.000Z', data: { key: 'main_farm', note: '农田' },
    },
    {
      docId: 'chests:15,64,12', domain: 'chests', id: '15,64,12',
      summary: `[chest/chest] @(15,64,12): wheat_seeds x32, wheat x18${longSuffix}`,
      score: 0.85, lexicalScore: 0.7, vectorScore: 0.8, pos: { x: 15, y: 64, z: 12 },
      distance: 7.5, updatedAt: '2026-05-31T20:00:00.000Z', data: { counts: { wheat_seeds: 32 } },
    },
    {
      docId: 'experience:exp-1', domain: 'experience', id: 'exp-1',
      summary: `[experience/completed] 维护农田: 收割后补种${longSuffix}`,
      score: 0.80, lexicalScore: 0.6, vectorScore: 0.75, updatedAt: '2026-05-31T19:00:00.000Z',
      data: { task: '维护农田', lessons: ['先收割再补种'] },
    },
    {
      docId: 'incidents:hazard-1', domain: 'incidents', id: 'hazard-1',
      summary: `[risk/environment] cactus @(12,64,14)${longSuffix}`,
      score: 0.71, updatedAt: '2026-05-30T00:00:00.000Z', data: { kind: 'hazard' },
    },
    {
      docId: 'world:home', domain: 'world', id: 'home',
      summary: `[world/structure] home @(0,64,0)${longSuffix}`,
      score: 0.55, updatedAt: '2026-05-29T00:00:00.000Z', data: { key: 'home' },
    },
    {
      docId: 'world:ore', domain: 'world', id: 'ore',
      summary: `[world/resource] iron_cave${longSuffix}`,
      score: 0.41, updatedAt: '2026-05-28T00:00:00.000Z', data: { key: 'ore' },
    },
    {
      docId: 'chests:220,64,220', domain: 'chests', id: '220,64,220',
      summary: `[chest/chest] @(220,64,220): wheat_seeds x32${longSuffix}`,
      score: 0.33, updatedAt: '2026-05-27T00:00:00.000Z', data: { counts: { wheat_seeds: 32 } },
    },
    {
      docId: 'experience:exp-2', domain: 'experience', id: 'exp-2',
      summary: `[experience/completed] 矿道施工${longSuffix}`,
      score: 0.21, updatedAt: '2026-05-26T00:00:00.000Z', data: { task: '矿道施工' },
    },
  ];
  const state: FakeMemorySourceState = {
    hits,
    searchCalls: [],
    directiveCalls: [],
    directiveContext: '1. [experience] 收割后立即补种小麦，避免踩踏耕地',
    failSearch: false,
    failDirective: false,
  };
  const source = createFakeMemorySource(state);
  const logger = new RecordingLogger();
  const clock = makeClock(BASE);
  const provider = createMemoryContextProvider({
    memory: source,
    logger,
    ttlMs: 60_000,
    chatSummaryChars: 80,
    richSummaryChars: 120,
  });
  const providers = createMemoryContextProviders({ memory: source });
  assert.equal(providers.length, 1);
  assert.equal(at(providers, 0).id, 'memory.hints');
  const broker = createContextBroker({
    clock: clock.clock,
    builtins: false,
    memoryHints: [provider],
  });
  assert.ok(broker.has('memory.hints'));

  const chat = await broker.build({
    audience: 'chat',
    query: '农田 wheat',
    scope: TEST_SCOPE,
    budget: { maxItems: 8, maxChars: 800 },
  });
  assert.ok(chat.items.length >= 1);
  assert.ok(chat.items.length <= 3);
  const chatChars = chat.items.reduce((sum, item) => sum + item.summary.length, 0);
  assert.ok(chatChars <= 320);
  for (const item of chat.items) {
    assert.equal(item.kind, 'memory');
    assert.equal(item.provenance.source, 'memory-prior');
    assert.ok(item.provenance.confidence >= 0 && item.provenance.confidence <= 1);
    assert.ok(Number.isFinite(item.provenance.observedAt));
    assert.equal(item.provenance.expiresAt, BASE + 60_000);
    assert.ok(item.summary.length <= 80);
    const data = item.data;
    assert.ok(isRecord(data));
    assert.equal(Object.hasOwn(data, 'data'), false);
    assert.equal(Object.hasOwn(data, 'docId'), false);
  }
  assert.equal(state.searchCalls.length, 1);
  const chatSearch = at(state.searchCalls, 0);
  assert.equal(chatSearch.query, '农田 wheat');
  assert.deepEqual(chatSearch.scope, TEST_SCOPE);
  assert.equal(chatSearch.limit, 3);
  assert.equal(chatSearch.position, undefined);
  assert.equal(state.directiveCalls.length, 0, 'chat budget is already filled by search hits');

  const worker = await broker.build({
    audience: 'worker',
    query: '农田 wheat',
    scope: TEST_SCOPE,
    budget: { maxItems: 10, maxChars: 1800 },
  });
  assert.ok(worker.items.length > chat.items.length);
  assert.ok(worker.items.length <= 10);
  const workerChars = worker.items.reduce((sum, item) => sum + item.summary.length, 0);
  assert.ok(workerChars <= 1800);
  const workerHitItems = worker.items.filter((item) => isRecord(item.data) && item.data['kind'] !== 'directive-hints');
  assert.ok(workerHitItems.length >= 3);
  const firstWorker = workerHitItems[0];
  assert.ok(firstWorker !== undefined);
  assert.ok(isRecord(firstWorker.data));
  assert.equal(typeof firstWorker.data['docId'], 'string');
  assert.equal(typeof firstWorker.data['score'], 'number');
  assert.ok(Object.hasOwn(firstWorker.data, 'data'));
  assert.ok(Object.hasOwn(firstWorker.data, 'lexicalScore'));
  assert.ok(Object.hasOwn(firstWorker.data, 'vectorScore'));
  assert.ok(Object.hasOwn(firstWorker.data, 'distance'));
  assert.ok(firstWorker.summary.length <= 120);
  const directiveItem = worker.items.find((item) => isRecord(item.data) && item.data['kind'] === 'directive-hints');
  assert.ok(directiveItem !== undefined);
  assert.ok(isRecord(directiveItem.data));
  assert.ok(Array.isArray(directiveItem.data['experiences']));
  assert.equal(state.searchCalls.length, 2);
  assert.equal(at(state.searchCalls, 1).limit, 10);
  assert.equal(state.directiveCalls.length, 1);
  assert.equal(at(state.directiveCalls, 0).query, '农田 wheat');

  const reflex = await broker.build({ audience: 'reflex', query: '农田', scope: TEST_SCOPE });
  assert.equal(reflex.items.length, 0);
  assert.equal(state.searchCalls.length, 2, 'reflex is not served by default');

  // Configured position and per-query position both reach MemoryHub.search.
  const configuredProvider = createMemoryContextProvider({
    memory: source,
    position: { x: 9, y: 64, z: 9 },
    maxItemsByAudience: { worker: 2 },
    maxCharsByAudience: { worker: 300 },
    chatSummaryChars: 80,
    richSummaryChars: 120,
    includeDirectiveHints: false,
  });
  const configured = await configuredProvider.provide({
    audience: 'worker', nowMs: BASE, query: '农田', scope: TEST_SCOPE,
    budget: { maxItems: 5, maxChars: 500 },
  });
  assert.equal(configured.length, 2);
  assert.deepEqual(at(state.searchCalls, 2).position, { x: 9, y: 64, z: 9 });
  assert.equal(at(state.searchCalls, 2).limit, 2);

  const positionProvider = createMemoryContextProvider({
    memory: source,
    maxItemsByAudience: { worker: 2 },
    maxCharsByAudience: { worker: 300 },
    chatSummaryChars: 80,
    richSummaryChars: 120,
    includeDirectiveHints: false,
  });
  const queryWithPosition = {
    audience: 'worker', nowMs: BASE, query: '农田', scope: TEST_SCOPE,
    budget: { maxItems: 5, maxChars: 500 }, position: { x: 1, y: 2, z: 3 },
  } satisfies ContextProviderQuery & { readonly position: unknown };
  const positioned = await positionProvider.provide(queryWithPosition);
  assert.equal(positioned.length, 2);
  assert.deepEqual(at(state.searchCalls, 3).position, { x: 1, y: 2, z: 3 });

  // Tight char budget truncates/limits output rather than overflowing.
  const tight = await provider.provide({
    audience: 'worker', nowMs: BASE, query: '农田', scope: TEST_SCOPE,
    budget: { maxItems: 10, maxChars: 30 },
  });
  assert.equal(tight.length, 1);
  assert.ok(at(tight, 0).summary.length <= 30);

  // Missing/throwing memory is isolated.
  const unavailable = createMemoryContextProvider({ memory: null });
  const unavailableItems = await unavailable.provide({
    audience: 'worker', nowMs: BASE, budget: { maxItems: 5, maxChars: 500 },
  });
  assert.deepEqual(unavailableItems, []);
  state.failSearch = true;
  const failLogger = new RecordingLogger();
  const failingProvider = createMemoryContextProvider({ memory: source, logger: failLogger });
  const failedItems = await failingProvider.provide({
    audience: 'worker', nowMs: BASE, budget: { maxItems: 5, maxChars: 500 },
  });
  assert.deepEqual(failedItems, []);
  assert.ok(failLogger.entries.some((entry) => entry.level === 'warn' && entry.message.includes('memory offline')));
  state.failSearch = false;

  // Directive-hints failure does not drop search hits.
  state.failDirective = true;
  const partialLogger = new RecordingLogger();
  const partialProvider = createMemoryContextProvider({
    memory: source, logger: partialLogger,
    maxItemsByAudience: { worker: 10 }, maxCharsByAudience: { worker: 3000 },
    chatSummaryChars: 20, richSummaryChars: 20,
  });
  const partialItems = await partialProvider.provide({
    audience: 'worker', nowMs: BASE, query: '农田', budget: { maxItems: 10, maxChars: 3000 },
  });
  assert.ok(partialItems.length >= 1);
  assert.ok(partialLogger.entries.some((entry) => entry.level === 'debug' && entry.message.includes('directive failed')));
  state.failDirective = false;

  // contextPack-only sources and malformed hits are supported.
  let packCalls = 0;
  const packSource: MemoryContextSource = {
    contextPack: (): Promise<unknown> => {
      packCalls += 1;
      return Promise.resolve({
        ok: true,
        hits: [{ domain: 'world', id: 'pack-hit', summary: 'pack fallback hint', score: 0.7 }],
      });
    },
  };
  const packProvider = createMemoryContextProvider({ memory: packSource, includeDirectiveHints: false });
  const packItems = await packProvider.provide({
    audience: 'chat', nowMs: BASE, budget: { maxItems: 5, maxChars: 500 },
  });
  assert.equal(packCalls, 1);
  assert.equal(packItems.length, 1);
  assert.equal(at(packItems, 0).summary, 'pack fallback hint');

  state.rawResult = {
    hits: [
      null,
      { summary: 42 },
      { summary: 'valid hint', domain: 'world', id: 'valid', score: 1.5 },
      { summary: 'no score or domain' },
    ],
  };
  const malformedProvider = createMemoryContextProvider({ memory: source, includeDirectiveHints: false });
  const malformedItems = await malformedProvider.provide({
    audience: 'chat', nowMs: BASE, budget: { maxItems: 5, maxChars: 500 },
  });
  assert.equal(malformedItems.length, 2);
  const firstMalformed = at(malformedItems, 0);
  assert.equal(firstMalformed.summary, 'valid hint');
  assert.equal(firstMalformed.provenance.confidence, 1);
  state.rawResult = undefined;

  // Real MemoryHub satisfies MemoryContextSource and composes with ContextBroker.
  const repo = new InMemoryRepository();
  const memory = await createMemoryModule(makeModuleOptions(repo, { embedding: { mode: 'local' } }));
  try {
    await memory.world.remember({
      scope: TEST_SCOPE, key: 'hint_farm', category: 'structure',
      value: { preset: 'crop_farm' }, note: '小麦农田 水源充足', pos: { x: 8, y: 64, z: 8 },
    });
    const realProvider = createMemoryContextProvider({
      memory: memory.hub, chatSummaryChars: 100, richSummaryChars: 200,
    });
    const realBroker = createContextBroker({ clock: clock.clock, builtins: false, memoryHints: [realProvider] });
    const realChat = await realBroker.build({ audience: 'chat', query: '小麦 农田', scope: TEST_SCOPE });
    assert.ok(realChat.items.length >= 1);
    assert.ok(realChat.items.length <= 3);
    const realWorker = await realBroker.build({ audience: 'worker', query: '小麦 农田', scope: TEST_SCOPE });
    assert.ok(realWorker.items.length >= realChat.items.length);
    const realItem = realWorker.items[0];
    assert.ok(realItem !== undefined);
    assert.equal(realItem.kind, 'memory');
    assert.match(realItem.summary, /hint_farm|小麦农田/);
    assert.equal(realItem.provenance.source, 'memory-prior');
    const realHint = await memory.hub.contextHints({ query: '小麦 农田', scope: TEST_SCOPE, audience: 'chat' });
    const firstHint: MemoryHint | undefined = realHint.hints[0];
    assert.ok(firstHint !== undefined);
    assert.equal(firstHint.domain, 'world');
  } finally {
    await memory.dispose();
  }
});

/* -------------------------------------------------------------------------- */
/* PostgreSQL integration tests                                               */
/* -------------------------------------------------------------------------- */

const DATABASE_URL = process.env['MC_AGENT_TEST_DATABASE_URL'];
const integrationOptions = {
  skip: DATABASE_URL === undefined ? 'MC_AGENT_TEST_DATABASE_URL is not configured' : false,
  timeout: 60_000,
};

interface PgTestContext {
  readonly pool: PgPool;
  readonly repo: MemoryRepository;
  readonly suffix: string;
}

async function withPgRepo(run: (context: PgTestContext) => Promise<void>): Promise<void> {
  assert.ok(DATABASE_URL !== undefined, 'MC_AGENT_TEST_DATABASE_URL must be configured');
  // Run each test in its own schema so global trim() calls in other test files
  // sharing mcagent_test cannot delete our scoped rows while tests run in parallel.
  const schema = `mca_rag_enhance_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const adminPool = createPostgresPool({ connectionString: DATABASE_URL, max: 1 });
  await adminPool.query(`CREATE SCHEMA ${schema}`);
  const scopedUrl = new URL(DATABASE_URL);
  scopedUrl.searchParams.set('options', `-c search_path=${schema}`);
  const pool = createPostgresPool({ connectionString: scopedUrl.toString(), max: 4 });
  try {
    await applyPostgresMigrations(pool);
    await run({
      pool,
      repo: createPostgresMemoryRepository(pool),
      suffix: randomUUID().slice(0, 8),
    });
  } finally {
    await pool.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await adminPool.end();
  }
}

async function cleanupPg(
  pool: SqlQueryable,
  scopeKeys: readonly string[],
  vectorModels: readonly string[],
): Promise<void> {
  const tables = [
    'memory_world_entries',
    'memory_episodes',
    'memory_experiences',
    'memory_incidents',
    'memory_hazards',
    'memory_candidates',
    'memory_chests',
  ];
  for (const table of tables) {
    await pool.query(`DELETE FROM ${table} WHERE scope_key = ANY($1::text[])`, [scopeKeys]);
  }
  if (vectorModels.length > 0) {
    await pool.query('DELETE FROM memory_rag_vectors WHERE model = ANY($1::text[])', [vectorModels]);
  }
}

void test('PostgreSQL memory hub: cross-domain RAG, scopes, spatial/recency and context hints', integrationOptions, async () => {
  await withPgRepo(async ({ pool, repo, suffix }) => {
    const scopePrimary: MemoryScope = {
      serverKey: `rag-pg-${suffix}`, dimension: 'overworld', worldId: `save-${suffix}`,
    };
    const scopeOther: MemoryScope = { serverKey: `rag-pg-other-${suffix}`, dimension: 'overworld' };
    const primaryKey = toScopeKey(scopePrimary);
    const otherKey = toScopeKey(scopeOther);
    const memory = await createMemoryModule(makeModuleOptions(repo, { embedding: { mode: 'local' } }));
    const hub = memory.hub;
    try {
      await hub.world.remember({
        scope: scopePrimary, key: 'main_farm', category: 'structure',
        value: { preset: 'crop_farm' }, note: '基地东侧小麦农田，水源充足 wheat seeds', pos: { x: 14, y: 64, z: 12 },
      });
      await hub.world.remember({
        scope: scopePrimary, key: 'home', category: 'structure',
        value: { kind: 'base' }, note: 'home base house 主人家', pos: { x: 0, y: 64, z: 0 },
      });
      await hub.world.remember({
        scope: scopePrimary, key: 'shared_farm', category: 'structure',
        value: { preset: 'crop_farm' }, note: 'crop_farm wheat 农田 小麦 seeds', pos: { x: 2, y: 64, z: 12 },
      });
      await hub.world.remember({
        scope: scopeOther, key: 'shared_farm', category: 'structure',
        value: { preset: 'crop_farm' },
        note: 'crop_farm wheat 农田 小麦 seeds otherscope_unique_marker', pos: { x: 2, y: 64, z: 12 },
      });
      await hub.chests.record({
        serverKey: scopePrimary.serverKey, dimension: scopePrimary.dimension, worldId: scopePrimary.worldId,
        pos: { x: 15, y: 64, z: 12 }, block: 'chest', title: '农田工具箱',
        items: [{ name: 'wheat_seeds', count: 32 }, { name: 'wheat', count: 18 }],
      });
      await hub.chests.record({
        serverKey: scopePrimary.serverKey, dimension: scopePrimary.dimension, worldId: scopePrimary.worldId,
        pos: { x: 220, y: 64, z: 220 }, block: 'chest', title: '远方仓库',
        items: [{ name: 'wheat_seeds', count: 32 }],
      });
      await hub.chests.record({
        serverKey: scopeOther.serverKey, dimension: scopeOther.dimension,
        pos: { x: 16, y: 64, z: 12 }, block: 'chest', title: '别人的箱子',
        items: [{ name: 'wheat_seeds', count: 8 }],
      });
      const recorded = await hub.experience.record({
        scope: scopePrimary, task: '维护基地小麦农田',
        summary: '收割成熟小麦后立刻补种 wheat_seeds，避免踩踏耕地',
        lessons: ['收割后立即补种 wheat_seeds', '不要在耕地上跳跃'],
        tags: ['farm', 'wheat', '农田', '小麦'], tools: ['mc_nav_action'], outcome: 'completed',
      });
      assert.ok(recorded !== null);
      await hub.incidents.observeChat(
        { text: 'AgentBot walked into a cactus' },
        { username: 'AgentBot', scope: scopePrimary, position: { x: 12, y: 64, z: 14 } },
      );
      await hub.episodes.append({
        scope: scopePrimary, kind: 'perception', source: 'perception', tool: 'perception',
        target: 'cactus', outcome: 'observed', summary: 'near cactus',
      });

      const farmSearch = await hub.search({
        query: '小麦 农田 wheat_seeds', scope: scopePrimary, position: { x: 13, y: 64, z: 12 }, limit: 10,
      });
      assert.equal(farmSearch.mode, 'local_bm25');
      assert.equal(farmSearch.ok, true);
      const foundDomains = new Set(farmSearch.hits.map((hit) => hit.domain));
      assert.ok(foundDomains.has('world'));
      assert.ok(foundDomains.has('chests'));
      assert.ok(foundDomains.has('experience'));
      assert.ok(farmSearch.count >= 3);
      for (const hit of farmSearch.hits) assert.equal(toScopeKey(hit.scope), primaryKey);
      assert.match(farmSearch.contextBlock, /1\./);

      const chestSearch = await hub.search({
        query: 'wheat_seeds', domains: ['chests'], scope: scopePrimary,
        position: { x: 15, y: 64, z: 12 }, limit: 5,
      });
      assert.equal(chestSearch.hits.length, 2);
      const nearChest = chestSearch.hits[0];
      const farChest = chestSearch.hits[1];
      assert.ok(nearChest !== undefined && farChest !== undefined);
      assert.equal(nearChest.domain, 'chests');
      assert.equal(nearChest.pos?.x, 15);
      assert.equal(nearChest.distance, 0);
      assert.ok((farChest.distance ?? 0) > 100);
      assert.ok(nearChest.score > farChest.score);

      const scopedMiss = await hub.search({ query: 'otherscope_unique_marker', scope: scopePrimary });
      assert.equal(scopedMiss.count, 0);
      const allScopesHit = await hub.search({
        query: 'otherscope_unique_marker', scope: scopePrimary, allScopes: true,
      });
      assert.equal(allScopesHit.count, 1);
      assert.equal(toScopeKey(at(allScopesHit.hits, 0).scope), otherKey);
      const scopes = await hub.search({
        query: 'crop_farm wheat 农田 小麦 seeds', scope: scopePrimary, allScopes: true,
        position: { x: 2, y: 64, z: 12 }, limit: 20,
      });
      const primaryShared = scopes.hits.find((hit) => (
        hit.domain === 'world' && toScopeKey(hit.scope) === primaryKey
        && hit.docId.endsWith(':shared_farm')
      ));
      const otherShared = scopes.hits.find((hit) => (
        hit.domain === 'world' && toScopeKey(hit.scope) === otherKey
        && hit.docId.endsWith(':shared_farm')
      ));
      assert.ok(primaryShared !== undefined && otherShared !== undefined);
      assert.ok(primaryShared.score > otherShared.score, 'same-scope hits are boosted in allScopes search');

      const pack = await hub.contextPack({ query: '小麦 农田 wheat_seeds', scope: scopePrimary, limit: 10 });
      assert.equal(pack.ok, true);
      assert.ok(pack.grouped.world.length >= 1);
      assert.ok(pack.grouped.chests.length >= 1);
      assert.ok(pack.grouped.experience.length >= 1);
      assert.ok(pack.contextBlock.length > 0);

      const hints = await hub.contextHints({
        query: '小麦 农田 wheat_seeds', scope: scopePrimary,
        position: { x: 13, y: 64, z: 12 }, audience: 'worker',
      });
      assert.equal(hints.ok, true);
      assert.equal(hints.action, 'context_hints');
      assert.equal(hints.audience, 'worker');
      assert.equal(hints.count, hints.hints.length);
      assert.ok(hints.hints.length >= 3);
      const hintDomains = new Set(hints.hints.map((hint) => hint.domain));
      assert.ok(hintDomains.has('world'));
      assert.ok(hintDomains.has('chests'));
      assert.ok(hintDomains.has('experience'));
      for (const hint of hints.hints) {
        assert.equal(typeof hint.id, 'string');
        assert.ok(Number.isFinite(hint.score));
      }
      const handledHints = await hub.handle(
        { action: 'context_hints', query: 'cactus', audience: 'chat' },
        scopePrimary,
      );
      assert.ok(isRecord(handledHints));
      const hintList = handledHints['hints'];
      assert.ok(Array.isArray(hintList));
      assert.ok(hintList.some((item) => isRecord(item) && item['domain'] === 'incidents'));

      const directive = await hub.directiveHints({ scope: scopePrimary, query: '农田 小麦 补种' });
      assert.equal(typeof directive.context, 'string');
      assert.ok(directive.context.length > 0);
      assert.ok(Array.isArray(directive.experiences));
      assert.ok(directive.experiences.length >= 1);

      const stats = await hub.stats({ scope: scopePrimary });
      assert.equal(stats.domains.world.entries, 3);
      assert.equal(stats.domains.chests.containers, 2);
      assert.equal(stats.domains.experience.entries, 1);
      assert.ok(stats.domains.incidents.incidents >= 1);
      assert.ok(stats.domains.incidents.hazards >= 1);
      assert.ok(stats.episodes.entries >= 2, `episode entries: ${String(stats.episodes.entries)}`);
      assert.equal(stats.rag.mode, 'local_bm25');
      assert.equal(stats.rag.source, 'postgres');
      assert.equal(stats.rag.remoteConfigured, false);
      const reindexed = await hub.reindex({ scope: scopePrimary });
      assert.equal(reindexed.ok, true);
      assert.equal(reindexed.mode, 'local');
      assert.equal(reindexed.indexed, 0);
      assert.ok(reindexed.total >= 6);

      const oldEntry: WorldEntryRecord = {
        id: `mem-old-${suffix}`, key: 'recency_old', scope: scopePrimary, category: 'general',
        value: 'old', note: 'recency_pg_token', createdAt: '2020-01-01T00:00:00.000Z',
        updatedAt: '2020-01-01T00:00:00.000Z',
      };
      await repo.upsertWorldEntry(oldEntry);
      await hub.world.remember({
        scope: scopePrimary, key: 'recency_new', category: 'general',
        value: 'new', note: 'recency_pg_token',
      });
      const recencySearch = await hub.search({
        query: 'recency_pg_token', domains: ['world'], scope: scopePrimary, limit: 5,
      });
      const recencyNew = recencySearch.hits.find((hit) => hit.docId.endsWith(':recency_new'));
      const recencyOld = recencySearch.hits.find((hit) => hit.docId.endsWith(':recency_old'));
      assert.ok(recencyNew !== undefined && recencyOld !== undefined);
      assert.ok(recencyNew.score > recencyOld.score);
      assert.equal(recencySearch.hits[0]?.docId, recencyNew.docId);

      // MemoryHub plugs directly into ContextBroker through the adapter.
      const broker = createContextBroker({
        clock: nodePlatform.clock,
        builtins: false,
        memoryHints: createMemoryContextProviders({
          memory: hub, chatSummaryChars: 100, richSummaryChars: 200,
        }),
      });
      const workerPacket = await broker.build({
        audience: 'worker', query: '小麦 农田 wheat_seeds', scope: scopePrimary,
      });
      const chatPacket = await broker.build({
        audience: 'chat', query: '小麦 农田 wheat_seeds', scope: scopePrimary,
      });
      assert.ok(workerPacket.items.length >= 1);
      assert.ok(workerPacket.items.length >= chatPacket.items.length);
      assert.ok(workerPacket.items.every((item) => item.kind === 'memory'));
      assert.ok(workerPacket.items.every((item) => item.provenance.source === 'memory-prior'));
    } finally {
      await memory.dispose();
      await cleanupPg(pool, [primaryKey, otherKey], []);
    }
  });
});

void test('PostgreSQL remote embeddings persist, reload without re-embedding, isolate models and degrade', integrationOptions, async () => {
  await withPgRepo(async ({ pool, repo, suffix }) => {
    const scope: MemoryScope = { serverKey: `rag-embed-${suffix}`, dimension: 'overworld' };
    const scopeKeyValue = toScopeKey(scope);
    const modelA = `rag-embed-a-${suffix}`;
    const modelB = `rag-embed-b-${suffix}`;
    const modelFail = `rag-embed-fail-${suffix}`;
    const url = 'https://embed.test/v1';
    const query = '农田 小麦 种地 crop_farm';
    try {
      const callsA: EmbedCall[] = [];
      const hubA = await createMemoryHub({
        repository: repo,
        platform: { ...nodePlatform, http: createEmbeddingHttp({ calls: callsA }) },
        embedding: { mode: 'auto', url, model: modelA },
      });
      try {
        await hubA.world.remember({
          scope, key: 'embed_farm', category: 'structure', value: { preset: 'crop_farm' },
          note: '农田 小麦 wheat crop_farm 种地', pos: { x: 14, y: 64, z: 12 },
        });
        await hubA.chests.record({
          serverKey: scope.serverKey, dimension: scope.dimension,
          pos: { x: 15, y: 64, z: 12 }, block: 'chest', title: '农田箱子',
          items: [{ name: 'wheat_seeds', count: 32 }],
        });
        const recorded = await hubA.experience.record({
          scope, task: '收割农田小麦并补种', summary: '农田 小麦 补种经验',
          lessons: ['先收割再补种'], tags: ['农田', '小麦'], tools: ['farm'], outcome: 'completed',
        });
        assert.ok(recorded !== null);
        assert.equal(recorded.embedding, 'pending');
        await hubA.experience.flush();
        const savedExperience = await repo.getExperience(recorded.entry.id);
        assert.ok(savedExperience !== null);
        assert.equal(hasVector(savedExperience.embedding), true);
        assert.equal(savedExperience.embeddingModel, modelA);
        assert.equal((await repo.loadVectors(modelA)).length, 0, 'experience embedding lives on the experience row');
        callsA.length = 0;

        const searchA = await hubA.search({
          query, scope, position: { x: 15, y: 64, z: 12 }, limit: 10,
        });
        assert.equal(searchA.mode, 'hybrid');
        assert.ok(searchA.hits.length >= 3);
        const searchDomains = new Set(searchA.hits.map((hit) => hit.domain));
        assert.ok(searchDomains.has('world'));
        assert.ok(searchDomains.has('chests'));
        assert.ok(searchDomains.has('experience'));
        assert.ok(searchA.hits.some((hit) => hit.vectorScore > 0.5));
        assert.ok(callsA.some((call) => call.inputs.length >= 2));
        assert.ok(callsA.some((call) => call.inputs.length === 1));
        const vectorsA = await repo.loadVectors(modelA);
        assert.ok(vectorsA.length >= 2);
        const worldVector = vectorsA.find((row) => row.docId.startsWith(`world:${scopeKeyValue}:`));
        assert.ok(worldVector !== undefined);
        assert.ok(worldVector.vector.length > 0);
        assert.equal(worldVector.model, modelA);
      } finally {
        await hubA.dispose();
      }

      // Fresh hub reloads persisted vectors; the same query only embeds the query text.
      const callsA2: EmbedCall[] = [];
      const hubA2 = await createMemoryHub({
        repository: repo,
        platform: { ...nodePlatform, http: createEmbeddingHttp({ calls: callsA2 }) },
        embedding: { mode: 'auto', url, model: modelA },
      });
      try {
        assert.ok(hubA2.rag.stats().cachedVectors >= 2);
        const searchA2 = await hubA2.search({
          query, scope, position: { x: 15, y: 64, z: 12 }, limit: 10,
        });
        assert.equal(searchA2.mode, 'hybrid');
        assert.equal(callsA2.length, 1);
        assert.deepEqual(at(callsA2, 0).inputs, [query]);
        assert.ok(searchA2.hits.length >= 3);
        assert.ok(searchA2.hits.some((hit) => hit.vectorScore > 0.5));
        await hubA2.search({ query, scope, limit: 10 });
        assert.equal(callsA2.length, 1, 'query embedding is cached within a hub');
      } finally {
        await hubA2.dispose();
      }

      // Different model starts with an empty cache and persists vectors under its own model.
      const callsB: EmbedCall[] = [];
      const hubB = await createMemoryHub({
        repository: repo,
        platform: { ...nodePlatform, http: createEmbeddingHttp({ calls: callsB }) },
        embedding: { mode: 'auto', url, model: modelB },
      });
      try {
        assert.equal(hubB.rag.stats().cachedVectors, 0);
        assert.equal(hubB.rag.embeddingModel, modelB);
        const searchB = await hubB.search({ query, scope, limit: 5 });
        assert.equal(searchB.mode, 'hybrid');
        assert.ok(callsB.some((call) => call.inputs.length >= 3));
        assert.ok(callsB.every((call) => call.model === modelB));
        const vectorsB = await repo.loadVectors(modelB);
        assert.ok(vectorsB.length >= 3);
        assert.ok(vectorsB.every((row) => row.model === modelB));
        const rowsForModelA = await repo.loadVectors(modelA);
        assert.equal(rowsForModelA.length, 0, 'model-A rows are not reused/kept as model-B rows');
      } finally {
        await hubB.dispose();
      }

      const hubA3 = await createMemoryHub({
        repository: repo,
        platform: { ...nodePlatform, http: createEmbeddingHttp({ calls: [] }) },
        embedding: { mode: 'auto', url, model: modelA },
      });
      try {
        assert.equal(hubA3.rag.stats().cachedVectors, 0, 'model-A cache was replaced by model-B rows');
      } finally {
        await hubA3.dispose();
      }

      // Remote failure degrades both hub RAG and experience retrieval to local lexical.
      const callsFail: EmbedCall[] = [];
      const hubFail = await createMemoryHub({
        repository: repo,
        platform: { ...nodePlatform, http: createEmbeddingHttp({ calls: callsFail, mode: 'http500' }) },
        embedding: { mode: 'auto', url, model: modelFail },
      });
      try {
        const failedSearch = await hubFail.search({ query: '农田 小麦 wheat', scope, limit: 5 });
        assert.equal(failedSearch.mode, 'local_bm25');
        assert.ok(failedSearch.hits.length >= 1);
        assert.equal(callsFail.length, 1, 'failed doc batch skips the query embedding');
        assert.equal((await repo.loadVectors(modelFail)).length, 0);

        const fallbackSearch = await hubFail.experience.search({ scope, query: '农田 小麦', limit: 5 });
        assert.equal(fallbackSearch.retrieval, 'local_lexical');
        assert.ok(fallbackSearch.count >= 1);
        const fallbackRecord = await hubFail.experience.record({
          scope, task: '远程不可用仍记录任务', summary: '农田远程降级日志', outcome: 'completed',
        });
        assert.ok(fallbackRecord !== null);
        assert.equal(fallbackRecord.embedding, 'pending');
        await hubFail.experience.flush();
        const fallbackStored = await repo.getExperience(fallbackRecord.entry.id);
        assert.equal(fallbackStored?.embedding, undefined);
        const fallbackHit = await hubFail.experience.search({
          scope, query: '远程不可用仍记录任务', limit: 5,
        });
        assert.ok(fallbackHit.count >= 1);
        assert.equal(fallbackHit.retrieval, 'local_lexical');
      } finally {
        await hubFail.dispose();
      }
    } finally {
      await cleanupPg(pool, [scopeKeyValue], [modelA, modelB, modelFail]);
    }
  });
});

void test('PostgreSQL ExperienceMemory/TaskLearning integrate with RAG and preserve vectors', integrationOptions, async () => {
  await withPgRepo(async ({ pool, repo, suffix }) => {
    const scope: MemoryScope = { serverKey: `rag-learn-${suffix}`, dimension: 'overworld' };
    const scopeKeyValue = toScopeKey(scope);
    const model = `rag-learn-${suffix}`;
    const calls: EmbedCall[] = [];
    const hub = await createMemoryHub({
      repository: repo,
      platform: { ...nodePlatform, http: createEmbeddingHttp({ calls }) },
      embedding: { mode: 'auto', url: 'https://embed.test/v1', model },
    });
    try {
      const recorded = await hub.experience.record({
        scope,
        task: '返回基地维护农田并补种小麦',
        summary: '收割成熟小麦并补种 wheat_seeds',
        lessons: ['先收割再补种', '不要在耕地上跳跃'],
        tags: ['农田', '小麦'], tools: ['mc_nav_action'], outcome: 'completed',
      });
      assert.ok(recorded !== null);
      assert.equal(recorded.embedding, 'pending');
      await hub.experience.flush();
      const stored = await repo.getExperience(recorded.entry.id);
      assert.ok(stored !== null);
      assert.equal(hasVector(stored.embedding), true);
      assert.equal(stored.embeddingModel, model);

      const searched = await hub.experience.search({ scope, query: '农田 小麦 补种', limit: 5 });
      assert.match(searched.retrieval, /hybrid/);
      assert.ok(searched.count >= 1);
      const top = at(searched.experiences, 0);
      const topTask = top.task ?? '';
      assert.match(topTask, /维护农田/);
      assert.ok(top.semanticScore > 0.5);
      assert.ok((top.reuseCount ?? 0) >= 1);

      const attempt = hub.learning.begin(scope, 'farm', 'wheat', 'maintain', {
        taskId: `task-${suffix}`, backend: 'mineflayer',
      });
      const finished = await attempt.finish('completed', { moves: 5, requested: 4, achieved: 4, remaining: 0 });
      assert.ok(finished !== undefined && finished !== null);
      const learnedId = finished.experienceId;
      assert.ok(typeof learnedId === 'string' && learnedId.length > 0);
      if (typeof learnedId !== 'string') throw new Error('missing learned experienceId');
      await hub.experience.flush();
      const learned = await repo.getExperience(learnedId);
      assert.ok(learned !== null);
      const learnedPerf = learned.performance;
      assert.ok(learnedPerf !== undefined);
      assert.equal(learnedPerf.attempts, 1);
      assert.equal(learnedPerf.successes, 1);
      assert.equal(hasVector(learned.embedding), true);
      assert.equal(learned.embeddingModel, model);
      const callsAfterFirstLearn = calls.length;

      const secondAttempt = hub.learning.begin(scope, 'farm', 'wheat', 'maintain', {
        taskId: `task-${suffix}-2`, backend: 'mineflayer',
      });
      const secondFinished = await secondAttempt.finish('failed', { moves: 3, reason: 'NO_PATH' });
      assert.ok(secondFinished !== undefined && secondFinished !== null);
      assert.equal(secondFinished.experienceId, learnedId);
      await hub.experience.flush();
      const learnedAgain = await repo.getExperience(learnedId);
      assert.ok(learnedAgain !== null);
      const learnedAgainPerf = learnedAgain.performance;
      assert.ok(learnedAgainPerf !== undefined);
      assert.equal(learnedAgainPerf.attempts, 2);
      assert.equal(learnedAgainPerf.failures, 1);
      assert.equal(learnedAgainPerf.lastFailure, 'NO_PATH');
      assert.equal(hasVector(learnedAgain.embedding), true);
      assert.equal(learnedAgain.embeddingModel, model);
      assert.ok(calls.length > callsAfterFirstLearn, 'changed lesson summary is re-embedded');

      const stats = await hub.learning.stats({ scope, tool: 'farm', target: 'wheat' });
      assert.equal(stats.strategies.length, 1);
      assert.equal(at(stats.strategies, 0).attempts, 2);
      assert.equal(at(stats.strategies, 0).failures, 1);
      const choice = await hub.learning.choose(scope, 'farm', 'wheat', ['maintain', 'manual']);
      assert.ok(choice !== null);
      assert.equal(choice.selected, 'maintain');

      const episodes = await hub.episodes.list({ scope, tool: 'farm', limit: 20 });
      assert.ok(episodes.count >= 2);
      assert.equal(episodes.episodes.filter((episode) => episode.experienceId === learnedId).length, 2);
      const episodeIds = new Set(episodes.episodes.map((episode) => episode.id));
      assert.equal(episodeIds.size, episodes.episodes.length);

      const hubSearch = await hub.search({
        query: '农田 小麦 补种 维护 wheat', scope, limit: 10,
      });
      assert.ok(hubSearch.hits.some((hit) => (
        hit.domain === 'experience'
        && (hit.id === recorded.entry.id || hit.id === learnedId)
      )));
      assert.ok(hubSearch.hits.some((hit) => hit.domain === 'experience' && hit.vectorScore > 0.3));
      const handled = await hub.handle({ action: 'strategy_stats', tool: 'farm', target: 'wheat' }, scope);
      assert.ok(isRecord(handled));
      assert.equal(handled['ok'], true);
      assert.equal(handled['action'], 'strategy_stats');
      assert.equal(handled['count'], 1);
    } finally {
      await hub.dispose();
      await cleanupPg(pool, [scopeKeyValue], [model]);
    }
  });
});

void test('PostgreSQL sink + context provider round-trip through MemoryHub', integrationOptions, async () => {
  await withPgRepo(async ({ pool, repo, suffix }) => {
    const scope: MemoryScope = { serverKey: `rag-adapter-${suffix}`, dimension: 'overworld' };
    const scopeKeyValue = toScopeKey(scope);
    const memory = await createMemoryModule(makeModuleOptions(repo, { embedding: { mode: 'local' } }));
    try {
      const sink = createPerceptionMemorySink({ memory: memory.hub });
      const furnacePos = { x: 5, y: 64, z: -2 };
      await sink.write([
        makePassiveEvent({
          id: 'ev:pg:place', type: 'ownership-evidence',
          summary: 'owner(Alice) placed minecraft:furnace at 5,64,-2',
          scope: { serverKey: scope.serverKey, dimension: scope.dimension, host: '127.0.0.1', port: 25565 },
          payload: {
            block: { id: 'minecraft:furnace' }, position: furnacePos, player: { name: 'Alice' },
          },
          ownership: makeOwnership({
            id: 'evidence:pg:place', action: 'place',
            blockName: 'minecraft:furnace', position: furnacePos,
          }),
        }),
        makePassiveEvent({
          id: 'ev:pg:craft', type: 'crafted',
          summary: 'owner(Alice) crafted minecraft:torch x4',
          scope: { serverKey: scope.serverKey, dimension: scope.dimension, host: '127.0.0.1', port: 25565 },
          payload: {
            item: { id: 'minecraft:torch', count: 4 }, position: furnacePos, player: { name: 'Alice' },
          },
        }),
        makePassiveEvent({
          id: 'ev:pg:death', type: 'death', summary: 'owner(Alice) died at 7,64,7',
          scope: { serverKey: scope.serverKey, dimension: scope.dimension, host: '127.0.0.1', port: 25565 },
          payload: { position: { x: 7, y: 64, z: 7 }, player: { name: 'Alice' } },
        }),
      ]);
      const placements = await memory.world.findPlacements({ scope, names: ['minecraft:furnace'] });
      assert.equal(placements.length, 1);
      assert.deepEqual(at(placements, 0).pos, furnacePos);
      const recentIncidents = await memory.incidents.recent({ scope });
      assert.ok(recentIncidents.incidents.some((incident) => incident.type === 'death'));
      const episodes = await memory.episodes.list({ scope, limit: 20 });
      assert.equal(episodes.count, 3);

      const broker = createContextBroker({
        clock: nodePlatform.clock,
        builtins: false,
        memoryHints: createMemoryContextProviders({
          memory: memory.hub, chatSummaryChars: 100, richSummaryChars: 220,
        }),
      });
      const worker = await broker.build({ audience: 'worker', query: 'furnace 箱子 熔炉', scope });
      assert.ok(worker.items.length >= 1);
      assert.ok(worker.items.some((item) => item.kind === 'memory' && item.summary.includes('furnace')));
      const chat = await broker.build({ audience: 'chat', query: 'furnace 箱子 熔炉', scope });
      assert.ok(chat.items.length <= 3);
      assert.ok(worker.items.length >= chat.items.length);
    } finally {
      await memory.dispose();
      await cleanupPg(pool, [scopeKeyValue], []);
    }
  });
});
