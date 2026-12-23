import test from 'node:test';
import assert from 'node:assert/strict';

import type {
  EnvPort,
  HttpClientPort,
  HttpRequestInit,
  HttpResponsePort,
} from '../../src/ports/platform.ts';
import { nodePlatform } from '../../src/runtime/platform/node.ts';
import {
  createMemoryModule,
  type MemoryModule,
} from '../../src/modules/memory/module.ts';
import {
  createMemoryHub,
  type HubSearchResult,
} from '../../src/modules/memory/hub.ts';
import {
  asArray,
  isRecord,
  pickText,
  toText,
  type DamageClassifierPort,
} from '../../src/modules/memory/deps.ts';
import { WorldMemory } from '../../src/modules/memory/world-memory.ts';
import { EpisodeMemory } from '../../src/modules/memory/episodes.ts';
import { ExperienceMemory } from '../../src/modules/memory/experience-memory.ts';
import { IncidentMemory, parseDeathMessage } from '../../src/modules/memory/incident-memory.ts';
import { ChestMemory, posKey } from '../../src/modules/memory/chest-memory.ts';
import { TaskLearning, summarizeExecution, failureReason } from '../../src/modules/memory/learning.ts';
import { observeSkill } from '../../src/modules/memory/skill-outcomes.ts';
import {
  RagEngine,
  cosineSimilarity,
  createHashText,
  hashText,
  normalizeVector,
  tokenizeForRag,
  type MemoryDocument,
} from '../../src/modules/memory/rag-engine.ts';
import type { MemoryRepository } from '../../src/modules/memory/repository.ts';
import {
  normalizeScope,
  sameScope,
  scopeFromIdentity,
  scopeKey,
} from '../../src/modules/memory/scope.ts';
import type {
  CandidateRecord,
  ChestRecord,
  EpisodeQuery,
  EpisodeRecord,
  ExperienceRecord,
  HazardRecord,
  IncidentRecord,
  JsonRecord,
  MemoryScope,
  RagVectorRecord,
  WorldEntryRecord,
} from '../../src/modules/memory/types.ts';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const SCOPE: MemoryScope = { serverKey: '127.0.0.1:25565', dimension: 'overworld' };

function worldStorageKey(entry: WorldEntryRecord): string {
  return `${scopeKey(entry.scope)}::${entry.key}`;
}

class FakeMemoryRepository implements MemoryRepository {
  private readonly worldEntries = new Map<string, WorldEntryRecord>();
  private episodeRows: EpisodeRecord[] = [];
  private readonly experienceRows = new Map<string, ExperienceRecord>();
  private incidentRows: IncidentRecord[] = [];
  private readonly hazardRows = new Map<string, HazardRecord>();
  private readonly candidateRows = new Map<string, CandidateRecord>();
  private readonly chestRows = new Map<string, ChestRecord>();
  private readonly vectorRows = new Map<string, RagVectorRecord>();

  listWorldEntries(scopeKeyFilter: string | null): Promise<WorldEntryRecord[]> {
    const rows = [...this.worldEntries.values()]
      .filter((entry) => scopeKeyFilter === null || scopeKey(entry.scope) === scopeKeyFilter)
      .map((entry) => clone(entry));
    return Promise.resolve(rows);
  }

  upsertWorldEntry(entry: WorldEntryRecord): Promise<void> {
    this.worldEntries.set(worldStorageKey(entry), clone(entry));
    return Promise.resolve();
  }

  upsertWorldEntries(entries: readonly WorldEntryRecord[]): Promise<void> {
    for (const entry of entries) this.worldEntries.set(worldStorageKey(entry), clone(entry));
    return Promise.resolve();
  }

  deleteWorldEntries(scopeKeyValue: string, keys: readonly string[]): Promise<number> {
    let removed = 0;
    for (const [storageKey, entry] of [...this.worldEntries.entries()]) {
      if (scopeKey(entry.scope) === scopeKeyValue && keys.includes(entry.key)) {
        this.worldEntries.delete(storageKey);
        removed++;
      }
    }
    return Promise.resolve(removed);
  }

  deleteExpiredWorldEntries(nowIso: string): Promise<number> {
    const now = Date.parse(nowIso);
    let removed = 0;
    for (const [storageKey, entry] of [...this.worldEntries.entries()]) {
      if (entry.expiresAt && Date.parse(entry.expiresAt) <= now) {
        this.worldEntries.delete(storageKey);
        removed++;
      }
    }
    return Promise.resolve(removed);
  }

  trimWorldEntries(maxEntries: number): Promise<void> {
    if (this.worldEntries.size <= maxEntries) return Promise.resolve();
    const sorted = [...this.worldEntries.entries()]
      .sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
    for (const [storageKey] of sorted.slice(0, sorted.length - maxEntries)) {
      this.worldEntries.delete(storageKey);
    }
    return Promise.resolve();
  }

  hasEpisode(id: string): Promise<boolean> {
    return Promise.resolve(this.episodeRows.some((row) => row.id === id));
  }

  insertEpisodes(entries: readonly EpisodeRecord[]): Promise<void> {
    for (const entry of entries) this.episodeRows.push(clone(entry));
    return Promise.resolve();
  }

  listEpisodes(query: EpisodeQuery): Promise<EpisodeRecord[]> {
    const rows = this.episodeRows.filter((row) => {
      if (query.scopeKey !== undefined && scopeKey(row.scope) !== query.scopeKey) return false;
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
    }).map((row) => clone(row)).sort((a, b) => a.at.localeCompare(b.at));
    return Promise.resolve(rows);
  }

  clearEpisodes(scopeKeyValue: string): Promise<number> {
    const before = this.episodeRows.length;
    this.episodeRows = this.episodeRows.filter((row) => scopeKey(row.scope) !== scopeKeyValue);
    return Promise.resolve(before - this.episodeRows.length);
  }

  trimEpisodes(limit: number): Promise<void> {
    this.episodeRows.sort((a, b) => a.at.localeCompare(b.at));
    if (this.episodeRows.length > limit) {
      this.episodeRows = this.episodeRows.slice(this.episodeRows.length - limit);
    }
    return Promise.resolve();
  }

  listExperiences(scopeKeyFilter: string | null): Promise<ExperienceRecord[]> {
    const rows = [...this.experienceRows.values()]
      .filter((entry) => scopeKeyFilter === null || scopeKey(entry.scope) === scopeKeyFilter)
      .map((entry) => clone(entry))
      .sort((a, b) => (a.updatedAt ?? '').localeCompare(b.updatedAt ?? ''));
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
      if (this.experienceRows.delete(id)) removed++;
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
    const rows = this.incidentRows
      .filter((row) => scopeKeyFilter === null || scopeKey(row.scope) === scopeKeyFilter)
      .map((row) => clone(row))
      .sort((a, b) => b.at.localeCompare(a.at));
    return Promise.resolve(rows);
  }

  insertIncident(record: IncidentRecord): Promise<void> {
    this.incidentRows.push(clone(record));
    return Promise.resolve();
  }

  trimIncidents(limit: number): Promise<void> {
    this.incidentRows.sort((a, b) => b.at.localeCompare(a.at));
    if (this.incidentRows.length > limit) this.incidentRows = this.incidentRows.slice(0, limit);
    return Promise.resolve();
  }

  listHazards(scopeKeyFilter: string | null): Promise<HazardRecord[]> {
    const rows = [...this.hazardRows.values()]
      .filter((row) => scopeKeyFilter === null || scopeKey(row.scope) === scopeKeyFilter)
      .map((row) => clone(row));
    return Promise.resolve(rows);
  }

  upsertHazard(record: HazardRecord): Promise<void> {
    this.hazardRows.set(record.key, clone(record));
    return Promise.resolve();
  }

  deleteHazards(keys: readonly string[]): Promise<number> {
    let removed = 0;
    for (const key of keys) {
      if (this.hazardRows.delete(key)) removed++;
    }
    return Promise.resolve(removed);
  }

  trimHazards(limit: number): Promise<void> {
    if (this.hazardRows.size <= limit) return Promise.resolve();
    const sorted = [...this.hazardRows.entries()]
      .sort((a, b) => a[1].lastAt.localeCompare(b[1].lastAt));
    for (const [key] of sorted.slice(0, sorted.length - limit)) this.hazardRows.delete(key);
    return Promise.resolve();
  }

  listCandidates(scopeKeyFilter: string | null): Promise<CandidateRecord[]> {
    const rows = [...this.candidateRows.values()]
      .filter((row) => scopeKeyFilter === null || scopeKey(row.scope) === scopeKeyFilter)
      .map((row) => clone(row));
    return Promise.resolve(rows);
  }

  upsertCandidate(record: CandidateRecord): Promise<void> {
    this.candidateRows.set(record.key, clone(record));
    return Promise.resolve();
  }

  deleteCandidates(keys: readonly string[]): Promise<number> {
    let removed = 0;
    for (const key of keys) {
      if (this.candidateRows.delete(key)) removed++;
    }
    return Promise.resolve(removed);
  }

  trimCandidates(limit: number): Promise<void> {
    if (this.candidateRows.size <= limit) return Promise.resolve();
    const sorted = [...this.candidateRows.entries()]
      .sort((a, b) => a[1].lastAt.localeCompare(b[1].lastAt));
    for (const [key] of sorted.slice(0, sorted.length - limit)) this.candidateRows.delete(key);
    return Promise.resolve();
  }

  listChests(scopeKeyValue: string): Promise<ChestRecord[]> {
    const rows = [...this.chestRows.values()]
      .filter((row) => scopeKey(row.scope) === scopeKeyValue)
      .map((row) => clone(row));
    return Promise.resolve(rows);
  }

  listAllChests(): Promise<ChestRecord[]> {
    return Promise.resolve([...this.chestRows.values()].map((row) => clone(row)));
  }

  getChest(scopeKeyValue: string, posKeyValue: string): Promise<ChestRecord | null> {
    const row = this.chestRows.get(`${scopeKeyValue}::${posKeyValue}`);
    return Promise.resolve(row ? clone(row) : null);
  }

  upsertChest(scopeKeyValue: string, record: ChestRecord): Promise<void> {
    this.chestRows.set(`${scopeKeyValue}::${posKey(record.pos)}`, clone(record));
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
    for (const [key] of rows.slice(0, Math.max(0, rows.length - maxVectors))) {
      this.vectorRows.delete(key);
    }
    return Promise.resolve();
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }
}

function createTestClock(startMs: number): {
  clock: { nowMs(): number; nowIso(): string };
  advance(ms: number): void;
} {
  let offset = 0;
  return {
    clock: {
      nowMs: (): number => startMs + offset,
      nowIso: (): string => new Date(startMs + offset).toISOString(),
    },
    advance(ms: number): void {
      offset += ms;
    },
  };
}

function createFakeEnv(values: Record<string, string> = {}): EnvPort {
  return {
    get: (name: string): string | undefined => values[name],
  };
}

function createFakeEmbeddingHttp(calls: string[]): HttpClientPort {
  return {
    fetch(url: string, init?: HttpRequestInit): Promise<HttpResponsePort> {
      calls.push(url);
      const parsed: unknown = JSON.parse(init?.body ?? '{}');
      const input = isRecord(parsed) && Array.isArray(parsed['input'])
        ? asArray(parsed['input']).filter((item): item is string => typeof item === 'string')
        : [];
      const data = input.map((text, index) => ({
        index,
        embedding: /(农田|小麦|种地|粮食|crop_farm|wheat)/i.test(text) ? [0.98, 0.05, 0.1] : [0.05, 0.98, 0.1],
      }));
      return Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: (): Promise<ArrayBuffer> => Promise.resolve(new ArrayBuffer(0)),
        text: (): Promise<string> => Promise.resolve(JSON.stringify({ data })),
        json: (): Promise<unknown> => Promise.resolve({ data }),
      });
    },
  };
}

void test('scope helpers normalize identity, dimensions and saves', () => {
  const fromIdentity = scopeFromIdentity({
    serverKey: '',
    host: '127.0.0.1',
    port: 25565,
    dimension: 'minecraft:Overworld',
    worldId: ' Save A ',
  });
  assert.deepEqual(fromIdentity, {
    serverKey: '127.0.0.1:25565',
    dimension: 'overworld',
    worldId: 'Save A',
  });
  assert.equal(scopeKey(fromIdentity), '127.0.0.1:25565|overworld|Save%20A');
  assert.equal(scopeKey(null), 'local|overworld');
  assert.equal(normalizeScope({ serverKey: '', dimension: 'minecraft:Nether' }).dimension, 'nether');
  assert.equal(sameScope(fromIdentity, { ...fromIdentity }), true);
  assert.equal(sameScope(fromIdentity, { ...fromIdentity, worldId: 'Save B' }), false);
});

void test('WorldMemory persists facts, expiry, placements, structures and route protection', async () => {
  const repository = new FakeMemoryRepository();
  const testClock = createTestClock(Date.parse('2026-01-01T00:00:00.000Z'));
  const world = new WorldMemory(repository, {
    clock: testClock.clock,
    ids: nodePlatform.ids,
    maxEntries: 32,
  });

  const remembered = await world.remember({
    scope: SCOPE,
    key: 'base_farm',
    category: 'structure',
    value: { preset: 'crop_farm' },
    note: '基地东侧小麦农田',
    pos: { x: 10.9, y: 64, z: 10.2 },
  });
  assert.equal(remembered.ok, true);
  assert.equal(remembered.scope.serverKey, SCOPE.serverKey);
  assert.match(remembered.entry.id, /^mem-/);
  assert.deepEqual(remembered.entry.pos, { x: 10.9, y: 64, z: 10.2 });
  const recalled = await world.recall({ scope: SCOPE, key: 'base_farm' });
  assert.equal(recalled.count, 1);
  assert.equal(recalled.entries[0]?.note, '基地东侧小麦农田');

  const refreshed = await world.remember({
    scope: SCOPE,
    key: 'base_farm',
    value: { preset: 'crop_farm', crop: 'wheat' },
    note: '农田水渠已修好',
  });
  assert.equal(refreshed.entry.id, remembered.entry.id, 'same key keeps its id');
  assert.ok(refreshed.entry.createdAt);

  await world.remember({ scope: SCOPE, key: 'stale', value: 'x', ttlMs: 1000 });
  testClock.advance(1001);
  assert.equal(await world.pruneExpired(), true);
  const afterExpiry = await world.recall({ scope: SCOPE });
  assert.equal(afterExpiry.entries.some((entry) => entry.key === 'stale'), false);
  assert.equal(afterExpiry.entries.some((entry) => entry.key === 'base_farm'), true);

  const placement = await world.rememberPlacement({
    scope: SCOPE,
    blockName: 'minecraft:furnace',
    pos: { x: 5.8, y: 64, z: 5.1 },
  });
  assert.ok(placement);
  const placements = await world.findPlacements({
    scope: SCOPE,
    names: ['minecraft:furnace'],
    near: { x: 6, y: 64, z: 5 },
    maxDistance: 10,
  });
  assert.equal(placements.length, 1);
  assert.equal(placements[0]?.name, 'furnace');
  assert.equal((await world.findPlacements({ scope: SCOPE, near: { x: 60, y: 64, z: 60 }, maxDistance: 5 })).length, 0);
  assert.equal((await world.findPlacements({ scope: SCOPE, category: null })).length, 1);
  const forgottenPlacement = await world.forgetPlacementAt({
    scope: SCOPE,
    pos: { x: 5, y: 64, z: 5 },
    blockName: 'furnace',
  });
  assert.equal(forgottenPlacement.removed, 1);
  assert.equal((await world.findPlacements({ scope: SCOPE, category: null })).length, 0);

  const structure = await world.rememberStructure({
    scope: SCOPE,
    name: 'farm_house',
    kind: 'house',
    bounds: { minX: 0, maxX: 10, minY: 60, maxY: 70, minZ: 0, maxZ: 10 },
    margin: 4,
    origin: { x: 5, y: 64, z: 5 },
    stations: [{ name: 'furnace', pos: { x: 6, y: 64, z: 6 } }],
  });
  assert.ok(structure);
  const structures = await world.findStructures({ scope: SCOPE, kind: 'house' });
  assert.equal(structures.length, 1);
  assert.equal(structures[0]?.['kind'], 'house');
  assert.equal((await world.isProtectedFromMining({ scope: SCOPE, pos: { x: 13, y: 65, z: 5 } })).protected, true);
  assert.equal((await world.isProtectedFromMining({ scope: SCOPE, pos: { x: 25, y: 64, z: 25 } })).protected, false);
  assert.equal((await world.isProtectedFromMining({ scope: SCOPE, pos: { x: 5, y: 40, z: 5 } })).protected, true);
  const station = await world.findPlacements({ scope: SCOPE, names: 'furnace' });
  assert.equal(station.length, 1);
  const stationItem = station[0];
  assert.ok(stationItem);
  assert.ok(stationItem.key.includes('Inside') || stationItem.key.includes('furnace'));

  await world.rememberRoute({
    scope: SCOPE,
    route: {
      id: 'r1',
      shape: 'stair',
      status: 'building',
      targetLevel: 12,
      headroom: 3,
      entrance: { x: 1, y: 64, z: 1 },
      steps: [
        { stand: { x: 2, y: 64, z: 2 }, preserve: [{ x: 2, y: 64, z: 2 }] },
        { stand: { x: 3, y: 64, z: 2 } },
      ],
      completedSteps: 1,
    },
  });
  const routes = await world.findRoutes({ scope: SCOPE, near: { x: 1, y: 64, z: 1 }, targetLevel: 12 });
  assert.equal(routes.length, 1);
  assert.equal(routes[0]?.distance, 0);
  assert.equal((await world.isProtectedByRoute({ scope: SCOPE, pos: { x: 2, y: 64, z: 2 } })).reason, 'route-floor-or-pillar');
  assert.equal((await world.isProtectedByRoute({ scope: SCOPE, pos: { x: 2, y: 65, z: 2 } })).reason, 'route-corridor');
  assert.equal((await world.isProtectedByRoute({ scope: SCOPE, pos: { x: 3, y: 64, z: 2 } })).protected, false);
  const updatedRoute = await world.updateRouteProgress({ scope: SCOPE, id: 'r1', patch: { status: 'complete' } });
  assert.equal(updatedRoute?.['status'], 'complete');
  assert.equal((await world.isProtectedByRoute({ scope: SCOPE, pos: { x: 3, y: 64, z: 2 } })).protected, true);
  assert.equal((await world.forgetRoute({ scope: SCOPE, id: 'r1' })).removed, true);
  assert.equal((await world.findRoutes({ scope: SCOPE })).length, 0);

  const sector = await world.recordSurveySector({ scope: SCOPE, pos: { x: 40, y: 70, z: -20 }, radius: 48 });
  assert.ok(sector);
  const sectors = await world.listSurveySectors({ scope: SCOPE });
  assert.equal(sectors.length, 1);
  const sectorItem = sectors[0];
  assert.ok(sectorItem);
  assert.equal(sectorItem.sx, 1);
  assert.equal(sectorItem.sz, -1);

  const snapshot = await world.snapshot({ scope: SCOPE });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.scopes, 1);
  assert.ok(snapshot.entries.length >= 3);
  const summary = await world.summary(SCOPE);
  assert.equal(summary.source, 'postgres');
  assert.ok(summary.entries >= 3);

  const forgotten = await world.forget({ scope: SCOPE, key: 'base_farm' });
  assert.equal(forgotten.removed, 1);
  await assert.rejects(
    async () => { await world.forget({ scope: SCOPE, key: '  ' }); },
    { code: 'INVALID_ARGS' },
  );
  await assert.rejects(
    async () => { await world.handle({ action: 'clear_world' }, SCOPE); },
    { code: 'INVALID_ARGS' },
  );
  const viaHandle = await world.handle({ action: 'remember', key: 'gate', value: 'bluegate' }, SCOPE);
  assert.equal(viaHandle['ok'], true);
  const recalledHandle = await world.handle({ action: 'recall', key: 'gate' }, SCOPE);
  assert.equal((await world.recall({ scope: SCOPE, key: 'gate' })).count, 1);
  assert.equal(Array.isArray(recalledHandle['entries']), true);
  const cleared = await world.handle({ action: 'clear_world', confirm: true }, SCOPE);
  assert.ok(typeof cleared['removed'] === 'number');
  assert.equal((await world.recall({ scope: SCOPE })).count, 0);
});

void test('EpisodeMemory appends, dedupes, imports history, lists and clears per scope', async () => {
  const repository = new FakeMemoryRepository();
  const testClock = createTestClock(Date.parse('2026-01-02T00:00:00.000Z'));
  const episodes = new EpisodeMemory(repository, {
    ids: nodePlatform.ids,
    clock: testClock.clock,
    limit: 20,
  });
  const first = await episodes.append({
    kind: 'execution',
    scope: SCOPE,
    tool: 'mine',
    target: 'iron_ore',
    strategy: 'stair',
    outcome: 'completed',
    experienceId: 'exp-1',
    taskId: 'task-1',
    moves: 12,
  });
  assert.ok(first);
  assert.match(first.id, /^ep-/);
  assert.equal(first.scope.dimension, 'overworld');
  assert.equal(await episodes.append({ id: first.id, scope: SCOPE, outcome: 'failed' }), null);
  testClock.advance(1000);
  await episodes.append({
    kind: 'execution',
    scope: SCOPE,
    tool: 'mine',
    target: 'iron_ore',
    strategy: 'stair',
    outcome: 'failed',
    reason: 'NO_PATH',
    experienceId: 'exp-1',
    taskId: 'task-1',
  });
  assert.equal((await episodes.history('exp-1')).length, 2);
  const listed = await episodes.list({ scope: SCOPE, tool: 'mine' });
  assert.equal(listed.count, 2);
  assert.equal(listed.total, 2);
  assert.equal(listed.episodes[0]?.outcome, 'failed', 'most recent episode comes first');
  const byTask = await episodes.list({ taskId: 'task-1' });
  assert.equal(byTask.total, 2);

  await episodes.importHistory([{
    id: 'legacy-exp',
    scope: SCOPE,
    task: 'old task',
    updatedAt: '2025-12-01T00:00:00.000Z',
    history: [
      { summary: 'first attempt', outcome: 'completed', at: '2025-11-01T00:00:00.000Z', tags: ['old'] },
      { summary: 'second attempt', outcome: 'failed', at: '2025-11-02T00:00:00.000Z' },
    ],
  }]);
  const imported = await episodes.history('legacy-exp');
  assert.equal(imported.length, 2);
  const importedFirst = imported[0];
  assert.ok(importedFirst);
  assert.equal(importedFirst.id, 'legacy-legacy-exp-0');
  assert.equal(importedFirst['summary'], 'first attempt');
  await episodes.importHistory([{
    id: 'legacy-exp',
    scope: SCOPE,
    history: [{ at: '2025-11-01T00:00:00.000Z' }, { at: '2025-11-02T00:00:00.000Z' }],
  }]);
  assert.equal((await episodes.history('legacy-exp')).length, 2, 're-import is idempotent');

  await assert.rejects(
    async () => { await episodes.clear({ confirm: true, allScopes: true }, SCOPE); },
    { code: 'INVALID_ARGS' },
  );
  const cleared = await episodes.clear({ confirm: true }, SCOPE);
  assert.equal(cleared.removed, 4);
  assert.equal((await episodes.list({ scope: SCOPE })).total, 0);
});

void test('ExperienceMemory records, dedupes, learns search performance and observes with explicit context', async () => {
  const repository = new FakeMemoryRepository();
  const testClock = createTestClock(Date.parse('2026-01-03T00:00:00.000Z'));
  const episodes = new EpisodeMemory(repository, {
    ids: nodePlatform.ids,
    clock: testClock.clock,
    limit: 50,
  });
  const experience = new ExperienceMemory(repository, {
    episodes,
    embedding: { mode: 'local' },
    env: createFakeEnv(),
    http: nodePlatform.http,
    clock: testClock.clock,
    ids: nodePlatform.ids,
    maxEntries: 32,
  });

  const first = await experience.record({
    scope: SCOPE,
    task: '回基地维护农田并补种小麦',
    summary: '补种了 41 块空耕地的小麦，水源完好。',
    lessons: ['先检查水渠是否被堵', '收割成熟作物后再补种同种作物'],
    tags: ['农田', '小麦'],
    tools: ['mine', 'inventory'],
    outcome: 'completed',
    status: 'completed',
    directiveId: 'dir-1',
  });
  assert.ok(first);
  assert.equal(first.embedding, 'local');
  assert.equal(first.entry.hasEmbedding, false);
  testClock.advance(1000);
  const second = await experience.record({
    scope: SCOPE,
    task: '回基地维护农田并补种小麦',
    summary: '第二次维护：先收了成熟小麦再补齐 12 块空地。',
    lessons: ['补种前先确认背包种子数量'],
    tags: ['补种'],
    outcome: 'completed',
  });
  assert.ok(second);
  assert.equal(second.entry.id, first.entry.id, 'same task/scope/outcome refines one entry');
  assert.equal(second.entry.attempts, 2);
  const secondLessons = second.entry.lessons ?? [];
  assert.equal(secondLessons.includes('先检查水渠是否被堵'), true);
  assert.equal(secondLessons.includes('补种前先确认背包种子数量'), true);
  await experience.record({
    scope: SCOPE,
    task: '去矿洞挖铁矿石',
    summary: '沿着已探明矿道挖到 12 块铁矿石，避开岩浆。',
    lessons: ['进矿洞先带火把和石镐'],
    tags: ['铁矿', '矿洞'],
    outcome: 'completed',
  });
  const searched = await experience.search({ scope: SCOPE, query: '农田的小麦怎么补种', limit: 5 });
  assert.equal(searched.retrieval, 'local_lexical');
  assert.ok(searched.count >= 1);
  const searchedFirst = searched.experiences[0];
  assert.ok(searchedFirst);
  assert.match(searchedFirst.task ?? '', /农田/);
  assert.equal(searchedFirst.hasEmbedding, false);
  assert.ok((searchedFirst.reuseCount ?? 0) >= 1);
  assert.equal(Object.hasOwn(searchedFirst, 'embedding'), false);
  assert.equal((await experience.search({ scope: { serverKey: 'other:25565', dimension: 'overworld' }, query: '农田' })).count, 0);
  const listed = await experience.list({ scope: SCOPE, limit: 1 });
  assert.equal(listed.count, 1);
  assert.ok(Array.isArray(listed.experiences[0]?.['history']));
  const summary = await experience.summary();
  assert.equal(summary.source, 'postgres');
  assert.equal(summary.entries, 2);
  assert.equal(summary.embedding.remote, false);

  const learning = new TaskLearning(experience, episodes, {
    context: nodePlatform.createAsyncContext<JsonRecord>(),
    clock: testClock.clock,
    ids: nodePlatform.ids,
  });
  await learning.within({ goalId: 'goal-1' }, async (): Promise<void> => {
    await Promise.resolve();
    assert.equal(learning.owner?.['goalId'], 'goal-1');
  });
  const attempt = learning.begin(SCOPE, 'mine', 'iron_ore', 'stair', {
    taskId: 'task-9',
    backend: 'mineflayer',
    decision: { baseline: 'stair', changed: false },
  });
  const finished = await attempt.finish('completed', { moves: 12, requested: 4, achieved: 4, remaining: 0 });
  assert.ok(finished);
  assert.equal(finished.outcome, 'completed');
  assert.equal(finished.taskId, 'task-9');
  assert.ok(finished.experienceId);
  assert.equal(await attempt.finish('failed'), undefined, 'finish is idempotent');
  const entriesAfter = await experience.listEntries(SCOPE);
  const learned = entriesAfter.find((entry) => entry.performance?.tool === 'mine'
    && entry.performance.target === 'iron_ore' && entry.performance.strategy === 'stair');
  assert.ok(learned, 'execution creates a performance entry');
  const learnedPerf = learned.performance;
  assert.ok(learnedPerf);
  assert.equal(learnedPerf.attempts, 1);
  assert.equal(learnedPerf.successes, 1);
  assert.equal(learnedPerf.meanMoves, 12);

  const secondAttempt = learning.begin(SCOPE, 'mine', 'iron_ore', 'stair', { taskId: 'task-10' });
  const secondFinished = await secondAttempt.finish('failed', { moves: 3, reason: 'NO_PATH' });
  assert.ok(secondFinished);
  assert.equal(secondFinished.experienceId, learned.id, 'matching trials reuse the experience entry');
  assert.equal(secondFinished.reason, 'NO_PATH');
  const [statsEntry] = (await experience.listEntries(SCOPE))
    .filter((entry) => entry.id === learned.id);
  assert.ok(statsEntry);
  const statsPerf = statsEntry.performance;
  assert.ok(statsPerf);
  assert.equal(statsPerf.attempts, 2);
  assert.equal(statsPerf.failures, 1);
  assert.equal(statsPerf.lastFailure, 'NO_PATH');
  const stats = await learning.stats({ scope: SCOPE, tool: 'mine', target: 'iron_ore' });
  assert.equal(stats.strategies.length, 1);
  assert.equal(stats.count, 1);
  const choice = await learning.choose(SCOPE, 'mine', 'iron_ore', ['stair', 'tunnel']);
  assert.ok(choice);
  assert.equal(choice.selected, 'stair');
  assert.equal(choice.baseline, 'stair');
  assert.equal(choice.changed, false);
  assert.equal(choice.evidence.length, 2);

  const observedResult = await learning.observe(
    { scope: SCOPE, backend: 'mineflayer' },
    'dig_test',
    'target_a',
    'strategy_a',
    (): Promise<unknown> => Promise.resolve({ ok: true }),
    (result: unknown): JsonRecord => ({ outcome: isRecord(result) && result['ok'] === true ? 'completed' : 'failed' }),
  );
  assert.deepEqual(observedResult, { ok: true });
  assert.equal((await learning.stats({ scope: SCOPE, tool: 'dig_test' })).count, 1);
  await assert.rejects(
    async () => {
      await learning.observe(
        { scope: SCOPE },
        'dig_test',
        'target_b',
        'strategy_b',
        (): Promise<unknown> => Promise.reject(new Error('boom')),
        (): JsonRecord => ({ outcome: 'completed' }),
      );
    },
    /boom/,
  );
  assert.equal(failureReason({ details: { reason: 'NO_PATH' } }), 'NO_PATH');
  assert.equal(summarizeExecution(null, {
    tool: 'build', target: 'house', strategy: 'execute', outcome: 'completed', durationMs: 100,
  }).performance.successRate, 1);

  const skillResult = await observeSkill(
    learning,
    { scope: SCOPE, backend: 'mineflayer' },
    'container',
    { action: 'withdraw', item: 'minecraft:iron_ingot', count: 4 },
    (): Promise<unknown> => Promise.resolve({ ok: true, withdrawn: { iron_ingot: 4 } }),
  );
  assert.deepEqual(skillResult, { ok: true, withdrawn: { iron_ingot: 4 } });
  const containerStats = await learning.stats({ scope: SCOPE, tool: 'container', target: 'iron_ingot' });
  assert.equal(containerStats.count, 1);
  assert.equal(containerStats.strategies[0]?.successes, 1);

  // A failing verification falls back to unverified and does not throw.
  await learning.observe(
    { scope: SCOPE },
    'build',
    'blueprint',
    'execute',
    (): Promise<unknown> => Promise.resolve({ ok: true, placed: 2 }),
    (): JsonRecord => { throw new Error('bad verification'); },
  );
  await experience.flush();
  const forgot = await experience.forget({ id: first.entry.id, scope: SCOPE });
  assert.equal(forgot.removed, 1);
  const remaining = await experience.list({ scope: SCOPE });
  assert.equal(remaining.experiences.some((entry) => entry['id'] === first.entry.id), false);
});

void test('IncidentMemory learns hazards, entity memory, death scenes and repeated contact blocks', async () => {
  const repository = new FakeMemoryRepository();
  const testClock = createTestClock(Date.parse('2026-01-04T00:00:00.000Z'));
  const incidents: IncidentMemory = new IncidentMemory(repository, {
    clock: testClock.clock,
    ids: nodePlatform.ids,
    damage: nodePlatformDamage,
  });
  await incidents.observeChat(
    { position: 'system', text: 'Offline walked into a cactus while trying to escape Zombie' },
    { username: 'Offline', scope: SCOPE, position: { x: 10, y: 64, z: -3 } },
  );
  const cactusRisk = await incidents.findRiskNear({ x: 11, y: 64, z: -3 }, { scope: SCOPE, radius: 2 });
  assert.equal(cactusRisk?.sourceName, 'cactus');
  assert.equal((await incidents.activeHazards({ scope: SCOPE })).length, 1);
  assert.equal((await incidents.recent({ scope: SCOPE })).incidents.length, 1);
  assert.equal((await incidents.findRiskNear({ x: 11, y: 64, z: -3 }, { scope: { serverKey: 'other', dimension: 'overworld' } })), null);

  const attacker = await incidents.recordDamage({
    damage: 3,
    health: 17,
    position: { x: 2, y: 70, z: 4 },
    attacker: { id: 9, name: 'modded:thorn_beast', position: { x: 3, y: 70, z: 4 } },
  }, { scope: SCOPE });
  assert.equal(attacker.sourceKind, 'entity');
  assert.equal(await incidents.findRiskNear({ x: 2, y: 70, z: 4 }, { scope: SCOPE, radius: 1 }), null);
  assert.equal(await incidents.isKnownEntityHostile('modded:thorn_beast', SCOPE), true);
  assert.equal(await incidents.isKnownEntityHostile('unknown_mob', SCOPE), false);
  assert.equal(await incidents.isKnownEntityHostile('player', SCOPE), false);
  const unknown = await incidents.recordDamage({ damage: 1, health: 16, position: { x: 20, y: 70, z: 20 } }, { scope: SCOPE });
  assert.equal(unknown.confidence, 0.2);
  assert.equal(await incidents.findRiskNear({ x: 20, y: 70, z: 20 }, { scope: SCOPE, radius: 1 }), null);

  await incidents.recordDeath({
    position: { x: 9.2, y: 70, z: 4.1 },
    nearbyBlocks: [
      { name: 'biomesoplenty:tiny_cactus', position: { x: 10, y: 70, z: 4 }, stateId: 77 },
      { name: 'minecraft:grass_block', position: { x: 9, y: 69, z: 4 } },
    ],
    nearbyEntities: [],
  }, { scope: SCOPE });
  const withCandidates = await incidents.recent({ scope: SCOPE });
  assert.equal(withCandidates.candidates.some((candidate) => candidate.blockName === 'biomesoplenty:tiny_cactus'), true);
  await incidents.observeChat(
    { position: 'system', text: 'Offline walked into a tiny cactus' },
    { username: 'Offline', scope: SCOPE, position: { x: 9.2, y: 70, z: 4.1 } },
  );
  const promoted = await incidents.findRiskNear({ x: 10, y: 70, z: 4 }, { scope: SCOPE, radius: 1 });
  assert.equal(promoted?.sourceName, 'tiny cactus');

  const contactEvidence: JsonRecord = {
    damage: 1,
    health: 19,
    position: { x: 0.2, y: 64, z: 0.2 },
    nearbyBlocks: [
      { name: 'examplemod:contact_panel', position: { x: 1, y: 64, z: 0 }, solid: true, boundingBox: 'block' },
      { name: 'minecraft:grass_block', position: { x: 0, y: 63, z: 0 }, solid: true, boundingBox: 'block' },
    ],
  };
  await incidents.recordDamage(contactEvidence, { scope: SCOPE });
  await incidents.recordDamage(contactEvidence, { scope: SCOPE });
  await incidents.recordDamage(contactEvidence, { scope: SCOPE });
  const repeatedRisk = await incidents.findRiskNear({ x: 1, y: 64, z: 0 }, { scope: SCOPE, radius: 1 });
  assert.ok(repeatedRisk);
  assert.equal(repeatedRisk.sourceName, 'examplemod:contact_panel');
  assert.equal(repeatedRisk.type, 'repeated_contact_damage');
  assert.equal(repeatedRisk.confidence, 0.7);

  await incidents.recordDeath({ position: { x: 4, y: 64, z: 4 } }, { scope: SCOPE });
  testClock.advance(1000);
  assert.equal((await incidents.recentDeaths({ scope: SCOPE, withinMs: 120000 })).length, 2);
  assert.equal((await incidents.recentDeaths({ scope: { serverKey: 'other:25565', dimension: 'overworld' } })).length, 0);
  const summary = await incidents.summary(SCOPE);
  assert.equal(summary.source, 'postgres');
  assert.ok(summary.incidents >= 5);
  assert.ok(summary.hazards >= 2);
  assert.ok(summary.candidates >= 2);
  const parsed = parseDeathMessage('Offline drowned', 'Offline');
  assert.equal(parsed?.sourceName, 'water');
  const viaHandle = await incidents.handle({ action: 'risk_at', pos: { x: 11, y: 64, z: -3 }, radius: 2 }, SCOPE);
  assert.ok(isRecord(viaHandle['risk']));

  const emptyRepo = new FakeMemoryRepository();
  const emptyIncidents = new IncidentMemory(emptyRepo, {
    clock: testClock.clock,
    ids: nodePlatform.ids,
    damage: nodePlatformDamage,
  });
  await emptyIncidents.recordDamage({
    damage: 2,
    health: 18,
    position: { x: 2, y: 64, z: 2 },
    attacker: { id: 4, name: 'zombie', position: { x: 2, y: 64, z: 2 } },
  }, { scope: SCOPE });
  assert.equal(await emptyIncidents.isKnownEntityHostile('zombie', SCOPE), true);
  assert.equal((await emptyIncidents.activeHazards({ scope: SCOPE })).length, 0);
  assert.equal(await emptyIncidents.findRiskNear({ x: 2, y: 64, z: 2 }, { scope: SCOPE, radius: 1 }), null);
});

const nodePlatformDamage: DamageClassifierPort = {
  isPlayerSource: (source: unknown): boolean => {
    if (!isRecord(source)) return false;
    return source['type'] === 'player' || typeof source['username'] === 'string';
  },
  assessDamage: (data: JsonRecord, recent) => {
    const damage = Number(data['damage']) || 0;
    const player = isRecord(data['attacker']) && (data['attacker']['type'] === 'player'
      || typeof data['attacker']['username'] === 'string');
    const heavy = damage >= 6;
    const repeated = recent.length >= 2;
    const hostile = Boolean(data['attacker']) && !player;
    return {
      player,
      heavy,
      repeated,
      danger: heavy || repeated || hostile,
      reason: heavy ? 'heavy_damage' : repeated ? 'repeated_damage' : hostile ? 'entity_attack' : 'unconfirmed',
    };
  },
};

void test('ChestMemory normalizes items, records containers and finds nearby supplies', async () => {
  const repository = new FakeMemoryRepository();
  const testClock = createTestClock(Date.parse('2026-01-05T00:00:00.000Z'));
  const chests = new ChestMemory(repository, { clock: testClock.clock });
  const first = await chests.record({
    serverKey: '127.0.0.1:25565',
    dimension: 'Overworld',
    pos: { x: 15.7, y: 64.2, z: 12.2 },
    block: 'minecraft:chest',
    title: '农田工具箱',
    items: [
      { slot: 0, name: 'minecraft:wheat_seeds', count: 32 },
      { index: 1, name: 'wheat', count: 18 },
      { name: 'stick', count: 0 },
      { name: 'minecraft:wheat_seeds', count: 8 },
    ],
  });
  assert.deepEqual(first.scope, { serverKey: '127.0.0.1:25565', dimension: 'overworld' });
  assert.deepEqual(first.pos, { x: 15, y: 64, z: 12 });
  assert.equal(first.block, 'chest');
  assert.equal(first.counts['wheat_seeds'], 40);
  assert.equal(first.counts['stick'], undefined);
  assert.equal(first.items.length, 3);
  assert.equal(first.totalItems, 58);
  const loaded = await chests.get({ serverKey: '127.0.0.1:25565', dimension: 'overworld', pos: { x: 15, y: 64, z: 12 } });
  assert.equal(loaded?.title, '农田工具箱');

  await chests.record({
    serverKey: '127.0.0.1:25565',
    dimension: 'overworld',
    pos: { x: 220, y: 64, z: 220 },
    block: 'chest',
    title: '远方仓库',
    items: [{ name: 'wheat_seeds', count: 32 }],
  });
  const nearby = await chests.listNearby({
    serverKey: '127.0.0.1:25565',
    dimension: 'overworld',
    origin: { x: 15, y: 64, z: 12 },
    radius: 10,
  });
  assert.equal(nearby.length, 1);
  const nearbyFirst = nearby[0];
  assert.ok(nearbyFirst);
  assert.equal(nearbyFirst.distance, 0);
  assert.equal(typeof nearbyFirst.ageMs, 'number');
  assert.equal((await chests.listNearby({ serverKey: '127.0.0.1:25565', dimension: 'overworld', radius: 10 })).length, 2);
  const found = await chests.findItem({
    serverKey: '127.0.0.1:25565',
    dimension: 'overworld',
    item: 'minecraft:wheat_seeds',
    origin: { x: 15, y: 64, z: 12 },
    radius: 10,
  });
  assert.equal(found.item, 'wheat_seeds');
  assert.equal(found.totalCount, 40);
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0]?.title, '农田工具箱');
  const allFound = await chests.findItem({ serverKey: '127.0.0.1:25565', dimension: 'overworld', item: 'wheat_seeds' });
  assert.equal(allFound.totalCount, 72);
  assert.equal(allFound.matches.length, 2);
  assert.equal(await chests.remove({ serverKey: '127.0.0.1:25565', dimension: 'overworld', pos: { x: 15, y: 64, z: 12 } }), true);
  assert.equal(await chests.get({ serverKey: '127.0.0.1:25565', dimension: 'overworld', pos: { x: 15, y: 64, z: 12 } }), null);
});

void test('RagEngine tokenizes, normalizes vectors, persists remote embeddings and MemoryHub routes domains', async () => {
  const tokens = tokenizeForRag('村庄 农田 wheat_seeds minecraft:iron_ore');
  assert.ok(tokens.includes('wheat_seeds'));
  assert.ok(tokens.includes('wheat'));
  assert.ok(tokens.includes('seeds'));
  assert.ok(tokens.includes('村庄'));
  assert.ok(tokens.includes('村'));
  assert.ok(tokens.includes('minecraft'));
  assert.ok(tokens.includes('iron'));
  assert.ok(tokens.includes('ore'));
  assert.ok(tokenizeForRag('iron_ore').includes('iron_ore'));
  assert.deepEqual(normalizeVector([3, 4]), [0.6, 0.8]);
  assert.equal(normalizeVector([0, 0]), null);
  assert.equal(normalizeVector(['x', 1]), null);
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(hashText('abc', nodePlatform.hashes).length, 16);
  assert.equal(createHashText(nodePlatform.hashes)('abc'), hashText('abc', nodePlatform.hashes));

  // Remote embeddings are persisted through the repository and reloaded by init().
  const vectorRepo = new FakeMemoryRepository();
  const calls: string[] = [];
  const testClock = createTestClock(Date.parse('2026-01-06T00:00:00.000Z'));
  const docs: MemoryDocument[] = [{
    docId: 'd1',
    domain: 'world',
    id: 'd1',
    text: 'crop_farm wheat',
    scope: SCOPE,
    summary: 'farm',
    data: { key: 'alpha_site' },
    updatedAt: testClock.clock.nowIso(),
  }];
  const rag = new RagEngine(vectorRepo, {
    hashes: nodePlatform.hashes,
    env: createFakeEnv(),
    http: createFakeEmbeddingHttp(calls),
    ids: nodePlatform.ids,
    clock: testClock.clock,
    embedding: { mode: 'auto', url: 'https://embed.example/v1', model: 'test-embed' },
  });
  await rag.init();
  const indexed = await rag.indexDocuments(docs, { background: false });
  assert.equal(indexed.indexed, 1);
  assert.equal(indexed.mode, 'hybrid');
  assert.equal(calls.length, 1);
  const stored = await vectorRepo.loadVectors('test-embed');
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.docId, 'd1');
  const hybrid = await rag.search(docs, { query: '种地 粮食', scope: SCOPE });
  assert.equal(hybrid.mode, 'hybrid');
  assert.ok(hybrid.hits.length >= 1);
  const hybridHit = hybrid.hits[0];
  assert.ok(hybridHit);
  assert.equal(hybridHit.docId, 'd1');
  assert.ok(hybridHit.vectorScore > 0.9);
  const reloaded = new RagEngine(vectorRepo, {
    hashes: nodePlatform.hashes,
    env: createFakeEnv(),
    http: createFakeEmbeddingHttp(calls),
    ids: nodePlatform.ids,
    clock: testClock.clock,
    embedding: { mode: 'auto', url: 'https://embed.example/v1', model: 'test-embed' },
  });
  await reloaded.init();
  assert.equal(reloaded.stats().cachedVectors, 1);
  assert.ok(reloaded.getCachedVector('d1', hashText('crop_farm wheat', nodePlatform.hashes)) !== null);
  assert.equal(reloaded.stats().source, 'postgres');

  // Full module factory: local mode (no network) with all four domains in one index.
  const repository = new FakeMemoryRepository();
  const memory: MemoryModule = await createMemoryModule({
    repository,
    platform: nodePlatform,
    embedding: { mode: 'local' },
  });
  const { hub } = memory;
  await hub.world.remember({
    scope: SCOPE,
    key: 'main_farm',
    category: 'structure',
    value: { preset: 'crop_farm' },
    note: '基地东侧小麦农田，水源充足',
    pos: { x: 14, y: 64, z: 12 },
  });
  await hub.world.remember({
    scope: SCOPE,
    key: 'iron_cave',
    category: 'resource',
    value: { ore: 'iron_ore' },
    note: '北面山谷露头铁矿',
    pos: { x: 10, y: 58, z: -40 },
  });
  await hub.chests.record({
    serverKey: SCOPE.serverKey,
    dimension: SCOPE.dimension,
    pos: { x: 15, y: 64, z: 12 },
    block: 'chest',
    title: '农田工具箱',
    items: [{ name: 'wheat_seeds', count: 32 }, { name: 'wheat', count: 18 }],
  });
  await hub.chests.record({
    serverKey: SCOPE.serverKey,
    dimension: SCOPE.dimension,
    pos: { x: 220, y: 64, z: 220 },
    block: 'chest',
    title: '远方仓库',
    items: [{ name: 'wheat_seeds', count: 32 }],
  });
  await hub.experience.record({
    scope: SCOPE,
    task: '维护基地小麦农田',
    summary: '收割成熟小麦后立刻补种，避免踩踏耕地',
    lessons: ['收割后立即补种 wheat_seeds', '不要在耕地上跳跃'],
    tags: ['farm', 'wheat', '农田'],
    tools: ['mc_nav_action'],
  });
  await hub.incidents.observeChat(
    { text: 'AgentBot walked into a cactus' },
    { username: 'AgentBot', scope: SCOPE, position: { x: 12, y: 64, z: 14 } },
  );

  const farmSearch: HubSearchResult = await hub.search({
    query: '小麦 农田 wheat_seeds',
    scope: SCOPE,
    position: { x: 12, y: 64, z: 12 },
    limit: 10,
  });
  assert.equal(farmSearch.ok, true);
  assert.equal(farmSearch.mode, 'local_bm25');
  assert.ok(farmSearch.count >= 3);
  const domainsFound = new Set(farmSearch.hits.map((hit) => hit.domain));
  assert.ok(domainsFound.has('world'));
  assert.ok(domainsFound.has('chests'));
  assert.ok(domainsFound.has('experience'));
  assert.ok(farmSearch.contextBlock.includes('1.'));

  const chestOnly = await hub.search({
    query: 'wheat_seeds',
    domains: ['chests'],
    scope: SCOPE,
    position: { x: 14, y: 64, z: 12 },
  });
  assert.equal(chestOnly.hits.length, 2);
  assert.equal(chestOnly.hits[0]?.pos?.x, 15);
  const riskSearch = await hub.search({ query: 'cactus 危险', domains: ['incidents'], scope: SCOPE });
  assert.ok(riskSearch.hits.length >= 1);
  assert.equal(riskSearch.hits[0]?.domain, 'incidents');

  const pack = await hub.contextPack({ query: '小麦 农田', scope: SCOPE });
  assert.equal(pack.ok, true);
  assert.ok(pack.grouped.world.length >= 1);
  assert.ok(pack.grouped.chests.length >= 1);
  assert.ok(pack.grouped.experience.length >= 1);
  assert.ok(pack.contextBlock.length > 0);

  const stats = await hub.stats({ scope: SCOPE });
  assert.equal(stats.domains.world.entries, 2);
  assert.equal(stats.domains.chests.containers, 2);
  assert.equal(stats.domains.experience.entries, 1);
  assert.ok(stats.domains.incidents.hazards >= 1);
  assert.ok(stats.episodes.entries >= 1);

  const reindexed = await hub.reindex({ scope: SCOPE });
  assert.equal(reindexed.ok, true);
  assert.equal(reindexed.indexed, 0);
  assert.ok(reindexed.total >= 5);

  const handledRemember = await hub.handle({ action: 'remember', key: 'gate', value: 'bluegate' }, SCOPE);
  if (!isRecord(handledRemember)) throw new Error('expected record result');
  assert.equal(handledRemember['ok'], true);
  const handledSearch = await hub.handle({ action: 'search', query: 'wheat 农田' }, SCOPE);
  if (!isRecord(handledSearch)) throw new Error('expected search result');
  assert.equal(handledSearch['action'], 'search');
  assert.ok(Number(handledSearch['count']) >= 2);
  const handledEpisodes = await hub.handle({ action: 'episodes' }, SCOPE);
  if (!isRecord(handledEpisodes)) throw new Error('expected episodes result');
  assert.equal(handledEpisodes['action'], 'episodes');
  const directive = await hub.directiveHints({ scope: SCOPE, query: '农田 小麦' });
  assert.equal(typeof directive.context, 'string');
  assert.ok(Array.isArray(directive.experiences));
  await assert.rejects(
    async () => { await hub.handle({ action: 'clear_world' }, SCOPE); },
    { code: 'INVALID_ARGS' },
  );
  const clearedWorld = await hub.handle({ action: 'clear_world', confirm: true }, SCOPE);
  if (!isRecord(clearedWorld)) throw new Error('expected clear result');
  assert.equal(clearedWorld['removed'], 3);
  // pass-through checks for the shared fake repo clone helpers and text helpers
  assert.equal(toText(12), '12');
  assert.equal(pickText('', 'fallback'), 'fallback');
  assert.equal(typeof repository.ping, 'function');
  await memory.dispose();
  const hub2 = await createMemoryHub({
    repository,
    platform: nodePlatform,
    embedding: { mode: 'local' },
  });
  const stats2 = await hub2.stats({ scope: SCOPE });
  assert.equal(stats2.ok, true);
  await hub2.dispose();
});
