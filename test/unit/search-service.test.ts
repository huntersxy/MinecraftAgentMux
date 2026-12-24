import test from 'node:test';
import assert from 'node:assert/strict';

import type { ClockPort, IdPort, LoggerPort } from '../../src/ports/platform.ts';
import type { ActionContext, SessionIdentity } from '../../src/ports/session.ts';
import { AgentError, CODES } from '../../src/shared/errors.ts';
import {
  createSearchService,
  GET_REASONS,
  SEARCH_WARNINGS,
  SearchResultRegistry,
  searchResultId,
  type ContainerIndexPort,
  type LiveContainerScanRequest,
  type LiveContainerScannerPort,
  type MemoryChestPort,
  type MemoryChestQuery,
  type MemoryChestRecord,
  type SearchHandle,
  type SearchService,
  type WithdrawContainerItemOutcome,
  type WithdrawContainerItemRequest,
} from '../../src/modules/acquisition/index.ts';
import type {
  ContainerItemIndexRecord,
  ContainerItemSearchQuery,
  Vec3,
} from '../../src/modules/perception/index.ts';

/* -------------------------------------------------------------------------- */
/* Fixtures & fakes                                                           */
/* -------------------------------------------------------------------------- */

const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const SCOPE_KEY = 'test-server|overworld|World%20A';

const IDENTITY: SessionIdentity = {
  serverKey: 'Test-Server',
  host: '127.0.0.1',
  port: 25565,
  dimension: 'minecraft:Overworld',
  worldId: 'World A',
};

function ctxOf(
  overrides: { readonly identity?: SessionIdentity; readonly signal?: AbortSignal; readonly deadlineMs?: number } = {},
): ActionContext {
  return {
    identity: overrides.identity ?? IDENTITY,
    ...(overrides.signal !== undefined ? { signal: overrides.signal } : {}),
    ...(overrides.deadlineMs !== undefined ? { deadlineMs: overrides.deadlineMs } : {}),
    traceId: 'search-service-test',
  };
}

interface FakeClock extends ClockPort {
  advance(ms: number): void;
  set(ms: number): void;
}

function createFakeClock(startMs: number): FakeClock {
  let current = startMs;
  return {
    nowMs: () => current,
    nowIso: () => new Date(current).toISOString(),
    advance(ms: number): void { current += ms; },
    set(ms: number): void { current = ms; },
  };
}

function createSystemClock(): ClockPort {
  return {
    nowMs: () => Date.now(),
    nowIso: () => new Date().toISOString(),
  };
}

const FIXED_IDS: IdPort = {
  uuid: (): string => '00000000-0000-4000-8000-000000000001',
};

interface LogEntry {
  readonly level: string;
  readonly message: string;
  readonly extra?: unknown;
}

class RecordingLogger implements LoggerPort {
  readonly entries: LogEntry[] = [];

  debug(message: string, extra?: unknown): void { this.entries.push({ level: 'debug', message, ...(extra !== undefined ? { extra } : {}) }); }
  info(message: string, extra?: unknown): void { this.entries.push({ level: 'info', message, ...(extra !== undefined ? { extra } : {}) }); }
  warn(message: string, extra?: unknown): void { this.entries.push({ level: 'warn', message, ...(extra !== undefined ? { extra } : {}) }); }
  error(message: string, extra?: unknown): void { this.entries.push({ level: 'error', message, ...(extra !== undefined ? { extra } : {}) }); }

  warnings(): readonly LogEntry[] {
    return this.entries.filter((entry) => entry.level === 'warn');
  }
}

function pos(x: number, y: number, z: number): Vec3 {
  return { x, y, z };
}

function keyOf(position: Vec3): string {
  return `${position.x},${position.y},${position.z}`;
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

interface IndexRecordInput {
  readonly itemId: string;
  readonly position: Vec3;
  readonly count: number;
  readonly lastVerifiedAt: string;
  readonly scopeKey?: string;
  readonly containerType?: string;
  readonly source?: string;
  readonly confidence?: number;
}

function indexRecord(input: IndexRecordInput): ContainerItemIndexRecord {
  return {
    scopeKey: input.scopeKey ?? SCOPE_KEY,
    itemId: input.itemId,
    containerPosKey: keyOf(input.position),
    count: input.count,
    ...(input.containerType !== undefined ? { containerType: input.containerType } : {}),
    containerPos: input.position,
    lastVerifiedAt: input.lastVerifiedAt,
    source: input.source ?? 'unit_test',
    confidence: input.confidence ?? 0.9,
  };
}

function rowKey(scopeKey: string, itemId: string, containerPosKey: string): string {
  return `${scopeKey}|${itemId}|${containerPosKey}`;
}

/** In-memory stand-in for the PostgreSQL atlas container item index. */
class MemoryContainerIndex implements ContainerIndexPort {
  readonly rows = new Map<string, ContainerItemIndexRecord>();
  readonly searchCalls: ContainerItemSearchQuery[] = [];
  readonly upsertCalls: ContainerItemIndexRecord[][] = [];
  readonly deleteCalls: { readonly scopeKey: string; readonly itemId: string; readonly containerPosKey: string }[] = [];
  failSearch: Error | null = null;
  failUpsert: Error | null = null;
  failDelete: Error | null = null;

  seed(...records: readonly ContainerItemIndexRecord[]): void {
    for (const record of records) {
      this.rows.set(rowKey(record.scopeKey, record.itemId, record.containerPosKey), record);
    }
  }

  row(scopeKey: string, itemId: string, containerPosKey: string): ContainerItemIndexRecord | undefined {
    return this.rows.get(rowKey(scopeKey, itemId, containerPosKey));
  }

  searchContainerItems(query: ContainerItemSearchQuery = {}): Promise<ContainerItemIndexRecord[]> {
    this.searchCalls.push(query);
    if (this.failSearch !== null) return Promise.reject(this.failSearch);
    const minCount = query.minCount ?? 1;
    const out: ContainerItemIndexRecord[] = [];
    for (const row of this.rows.values()) {
      if (query.scopeKey !== undefined && row.scopeKey !== query.scopeKey) continue;
      if (query.itemId !== undefined && row.itemId !== query.itemId) continue;
      if (row.count < minCount) continue;
      out.push({ ...row });
    }
    out.sort((a, b) => {
      if (a.lastVerifiedAt < b.lastVerifiedAt) return 1;
      if (a.lastVerifiedAt > b.lastVerifiedAt) return -1;
      return a.containerPosKey < b.containerPosKey ? -1 : a.containerPosKey > b.containerPosKey ? 1 : 0;
    });
    return Promise.resolve(query.limit !== undefined ? out.slice(0, query.limit) : out);
  }

  upsertContainerItems(records: readonly ContainerItemIndexRecord[]): Promise<void> {
    if (this.failUpsert !== null) return Promise.reject(this.failUpsert);
    const copy = records.map((record) => ({ ...record }));
    this.upsertCalls.push(copy);
    for (const record of copy) {
      this.rows.set(rowKey(record.scopeKey, record.itemId, record.containerPosKey), record);
    }
    return Promise.resolve();
  }

  deleteContainerItem(scopeKey: string, itemId: string, containerPosKey: string): Promise<boolean> {
    if (this.failDelete !== null) return Promise.reject(this.failDelete);
    this.deleteCalls.push({ scopeKey, itemId, containerPosKey });
    return Promise.resolve(this.rows.delete(rowKey(scopeKey, itemId, containerPosKey)));
  }
}

class FakeScanner implements LiveContainerScannerPort {
  readonly requests: LiveContainerScanRequest[] = [];
  readonly contexts: ActionContext[] = [];
  rows: ContainerItemIndexRecord[] = [];
  error: Error | null = null;

  scanLoadedContainers(
    request: LiveContainerScanRequest,
    ctx: ActionContext,
  ): Promise<readonly ContainerItemIndexRecord[]> {
    this.requests.push(request);
    this.contexts.push(ctx);
    if (ctx.signal?.aborted === true) return Promise.reject(new Error('scan aborted'));
    if (this.error !== null) return Promise.reject(this.error);
    return Promise.resolve(this.rows.map((row) => ({ ...row })));
  }
}

class FakeMemoryChests implements MemoryChestPort {
  readonly queries: MemoryChestQuery[] = [];
  readonly contexts: ActionContext[] = [];
  records: MemoryChestRecord[] = [];
  error: Error | null = null;

  listMemoryChests(query: MemoryChestQuery, ctx: ActionContext): Promise<readonly MemoryChestRecord[]> {
    this.queries.push(query);
    this.contexts.push(ctx);
    if (ctx.signal?.aborted === true) return Promise.reject(new Error('memory aborted'));
    if (this.error !== null) return Promise.reject(this.error);
    return Promise.resolve(this.records.map((record) => ({ ...record })));
  }
}

type ExecutorHandler = (
  request: WithdrawContainerItemRequest,
  ctx: ActionContext,
) => Promise<WithdrawContainerItemOutcome>;

class FakeGetExecutor {
  readonly requests: WithdrawContainerItemRequest[] = [];
  readonly contexts: ActionContext[] = [];
  outcome: WithdrawContainerItemOutcome = { ok: true, withdrawn: 1, verified: true };
  error: Error | null = null;
  handler: ExecutorHandler | null = null;

  withdrawContainerItem(
    request: WithdrawContainerItemRequest,
    ctx: ActionContext,
  ): Promise<WithdrawContainerItemOutcome> {
    this.requests.push(request);
    this.contexts.push(ctx);
    if (this.handler !== null) return this.handler(request, ctx);
    if (this.error !== null) return Promise.reject(this.error);
    return Promise.resolve({ ...this.outcome });
  }
}

function at<T>(list: readonly T[], index: number): T {
  const value = list[index];
  assert.ok(value !== undefined, `expected entry at index ${index}`);
  return value;
}

function isAgentErrorWith(error: unknown, code: string): boolean {
  return error instanceof AgentError && error.code === code;
}

async function setupHandle(options: {
  readonly count?: number;
  readonly lastVerifiedAt?: string;
  readonly containerType?: string;
  readonly position?: Vec3;
  readonly registryCapacity?: number;
} = {}): Promise<{
  readonly service: SearchService;
  readonly clock: FakeClock;
  readonly index: MemoryContainerIndex;
  readonly executor: FakeGetExecutor;
  readonly id: string;
  readonly position: Vec3;
}> {
  const clock = createFakeClock(T0);
  const index = new MemoryContainerIndex();
  const executor = new FakeGetExecutor();
  const position = options.position ?? pos(10, 64, 0);
  index.seed(indexRecord({
    itemId: 'iron_ingot',
    position,
    count: options.count ?? 5,
    containerType: options.containerType ?? 'chest',
    lastVerifiedAt: options.lastVerifiedAt ?? isoAt(T0 - 30_000),
  }));
  const service = createSearchService({
    clock,
    ids: FIXED_IDS,
    index,
    getExecutor: executor,
    ...(options.registryCapacity !== undefined ? { registryCapacity: options.registryCapacity } : {}),
  });
  const found = await service.search({ item: 'iron_ingot' }, ctxOf());
  const id = at(found.results, 0).id;
  return { service, clock, index, executor, id, position };
}

const NEVER: Promise<WithdrawContainerItemOutcome> = new Promise<WithdrawContainerItemOutcome>(() => {
  return;
});

/* -------------------------------------------------------------------------- */
/* Search tests                                                               */
/* -------------------------------------------------------------------------- */

void test('search degrades safely with no ports and returns empty ok results', async () => {
  const clock = createFakeClock(T0);
  const service = createSearchService({ clock });

  const result = await service.search({ item: 'minecraft:IRON_INGOT' }, ctxOf());
  assert.equal(result.ok, true);
  assert.equal(result.action, 'search');
  assert.equal(result.item, 'iron_ingot');
  assert.equal(result.count, 1);
  assert.deepEqual(result.results, []);
  assert.equal(result.total, 0);
  assert.equal(result.matchedCount, 0);
  assert.equal(result.indexedCandidates, 0);
  assert.equal(result.liveScanned, 0);
  assert.equal(result.scope, SCOPE_KEY);
  assert.equal(result.dimension, 'overworld');
  assert.equal(result.truncated, false);
  assert.equal(result.origin, undefined);
  assert.ok(result.warnings.includes(SEARCH_WARNINGS.INDEX_PORT_UNAVAILABLE));

  const nearby = await service.search({ item: 'iron_ingot', near: [0, 64, 0] }, ctxOf());
  assert.deepEqual(nearby.results, []);
  assert.equal(nearby.ok, true);
  assert.deepEqual(nearby.origin, { x: 0, y: 64, z: 0 });
  assert.equal(nearby.radius, 32);
  assert.ok(nearby.warnings.includes(SEARCH_WARNINGS.INDEX_PORT_UNAVAILABLE));
  assert.ok(nearby.warnings.includes(SEARCH_WARNINGS.LIVE_SCANNER_UNAVAILABLE));

  const emptyIndex = new MemoryContainerIndex();
  const indexedService = createSearchService({ clock, index: emptyIndex });
  const empty = await indexedService.search(
    { item: 'diamond', near: [0, 64, 0], includeLive: false, includeIndexed: true },
    ctxOf(),
  );
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.results, []);
  assert.equal(empty.total, 0);
  assert.equal(empty.liveScanned, 0);
  assert.equal(empty.warnings.includes(SEARCH_WARNINGS.LIVE_SCANNER_UNAVAILABLE), false);
  assert.equal(emptyIndex.searchCalls.length, 1);
});

void test('index candidates are never expired by age; lastVerifiedAt is metadata only', async () => {
  const clock = createFakeClock(T0);
  const index = new MemoryContainerIndex();
  const veryOld = isoAt(T0 - 30 * 24 * 60 * 60 * 1000);
  index.seed(
    indexRecord({ itemId: 'iron_ingot', position: pos(10, 64, 0), count: 5, lastVerifiedAt: isoAt(T0 - 60_000), containerType: 'chest' }),
    indexRecord({ itemId: 'iron_ingot', position: pos(20, 64, 0), count: 3, lastVerifiedAt: veryOld, containerType: 'barrel' }),
    indexRecord({ itemId: 'iron_ingot', position: pos(30, 64, 0), count: 12, lastVerifiedAt: isoAt(T0 - 120_000), containerType: 'chest' }),
    indexRecord({ itemId: 'iron_ingot', position: pos(40, 64, 0), count: 5, lastVerifiedAt: 'not-a-date', containerType: 'chest' }),
    indexRecord({ itemId: 'iron_ingot', position: pos(50, 64, 0), count: 2, lastVerifiedAt: isoAt(T0 - 60_000) }),
    indexRecord({ itemId: 'gold_ingot', position: pos(60, 64, 0), count: 9, lastVerifiedAt: isoAt(T0 - 60_000) }),
    indexRecord({ itemId: 'iron_ingot', position: pos(70, 64, 0), count: 7, lastVerifiedAt: isoAt(T0 - 60_000), scopeKey: 'other|overworld' }),
  );
  const service = createSearchService({ clock, ids: FIXED_IDS, index });

  const result = await service.search({ item: 'minecraft:iron_ingot' }, ctxOf());
  assert.equal(result.results.length, 5);
  assert.equal(result.total, 5);
  assert.equal(result.indexedCandidates, 5);
  assert.equal(result.matchedCount, 12 + 5 + 5 + 3 + 2);
  assert.equal(new Set(result.results.map((entry) => entry.id)).size, 5);
  assert.ok(result.results.every((entry) => entry.status === 'indexed'));
  assert.ok(result.results.every((entry) => entry.source === 'indexed'));
  assert.ok(result.results.every((entry) => entry.reason === undefined));
  assert.deepEqual(index.searchCalls[0], {
    scopeKey: SCOPE_KEY,
    itemId: 'iron_ingot',
    minCount: 1,
    limit: 80,
  });

  const first = at(result.results, 0);
  assert.equal(first.item, 'iron_ingot');
  assert.equal(first.status, 'indexed');
  assert.equal(first.source, 'indexed');
  assert.equal(first.count, 12);
  assert.equal(first.position.x, 30);
  assert.equal(first.containerPosKey, '30,64,0');
  assert.equal(first.containerType, 'chest');
  assert.equal(first.dimension, 'overworld');
  assert.equal(first.scopeKey, SCOPE_KEY);
  assert.equal(first.confidence, 0.9);
  assert.equal(first.sourceId, 'unit_test');
  assert.equal(first.distance, undefined);
  assert.equal(first.lastVerifiedAt, isoAt(T0 - 120_000));
  assert.equal(first.id, searchResultId('iron_ingot', SCOPE_KEY, '30,64,0'));

  const second = at(result.results, 1);
  assert.equal(second.status, 'indexed');
  assert.equal(second.count, 5);
  assert.equal(second.position.x, 10);

  /* An unparsable timestamp loses only metadata, never the candidate. */
  const noTimestamp = at(result.results, 2);
  assert.equal(noTimestamp.position.x, 40);
  assert.equal(noTimestamp.count, 5);
  assert.equal(noTimestamp.status, 'indexed');
  assert.equal(noTimestamp.lastVerifiedAt, undefined);

  /* Very old rows remain indexed candidates with their original timestamp. */
  const oldest = at(result.results, 3);
  assert.equal(oldest.position.x, 20);
  assert.equal(oldest.count, 3);
  assert.equal(oldest.containerType, 'barrel');
  assert.equal(oldest.status, 'indexed');
  assert.equal(oldest.lastVerifiedAt, veryOld);

  const small = at(result.results, 4);
  assert.equal(small.position.x, 50);
  assert.equal(small.count, 2);
  assert.equal(small.status, 'indexed');

  /* Without a live scan, includeUnloaded=false has no effect (no age filter). */
  const withoutLive = await service.search({ item: 'iron_ingot', includeUnloaded: false }, ctxOf());
  assert.equal(withoutLive.results.length, 5);
  assert.equal(withoutLive.total, 5);
  assert.ok(withoutLive.results.every((entry) => entry.status === 'indexed'));

  /* Advancing the clock by a year changes nothing: no TTL expiry exists. */
  clock.advance(365 * 24 * 60 * 60 * 1000);
  const later = await service.search({ item: 'iron_ingot' }, ctxOf());
  assert.equal(later.results.length, 5);
  assert.ok(later.results.every((entry) => entry.status === 'indexed'));
  assert.equal(at(later.results, 0).lastVerifiedAt, isoAt(T0 - 120_000));
  assert.equal(at(later.results, 0).id, first.id);
  const laterFiltered = await service.search({ item: 'iron_ingot', includeUnloaded: false }, ctxOf());
  assert.equal(laterFiltered.results.length, 5);

  const minCount = await service.search({ item: 'iron_ingot', count: 5 }, ctxOf());
  assert.equal(minCount.count, 5);
  assert.equal(minCount.results.length, 3);
  assert.ok(minCount.results.every((entry) => entry.count >= 5));
  assert.equal(at(index.searchCalls, index.searchCalls.length - 1).minCount, 5);
});

void test('live scan overrides index candidates, upserts all in-scope records and survives upsert failure', async () => {
  const clock = createFakeClock(T0);
  const index = new MemoryContainerIndex();
  index.seed(
    indexRecord({ itemId: 'iron_ingot', position: pos(10, 64, 0), count: 4, lastVerifiedAt: isoAt(T0 - 30_000), containerType: 'chest' }),
    indexRecord({ itemId: 'iron_ingot', position: pos(20, 64, 0), count: 2, lastVerifiedAt: isoAt(T0 - 30_000), containerType: 'chest' }),
  );
  const scanner = new FakeScanner();
  scanner.rows = [
    indexRecord({ itemId: 'iron_ingot', position: pos(10, 64, 0), count: 5, lastVerifiedAt: isoAt(T0), source: 'live_scan' }),
    indexRecord({ itemId: 'iron_ingot', position: pos(30, 64, 0), count: 3, lastVerifiedAt: isoAt(T0), source: 'live_scan', containerType: 'barrel' }),
    indexRecord({ itemId: 'gold_ingot', position: pos(30, 64, 0), count: 1, lastVerifiedAt: isoAt(T0), source: 'live_scan', containerType: 'barrel' }),
    indexRecord({ itemId: 'iron_ingot', position: pos(40, 64, 0), count: 8, lastVerifiedAt: 'garbage', source: 'live_scan' }),
    indexRecord({ itemId: 'iron_ingot', position: pos(50, 64, 0), count: 9, lastVerifiedAt: isoAt(T0), scopeKey: 'other|overworld' }),
    indexRecord({ itemId: 'iron_ingot', position: pos(60, 64, 0), count: 0, lastVerifiedAt: isoAt(T0) }),
  ];
  const service = createSearchService({ clock, ids: FIXED_IDS, index, liveScanner: scanner });

  const result = await service.search(
    { item: 'iron_ingot', near: { x: 0, y: 64, z: 0 }, radius: 50, limit: 10 },
    ctxOf(),
  );
  assert.equal(result.indexedCandidates, 2);
  assert.equal(result.liveScanned, 3);
  assert.equal(result.total, 4);
  assert.equal(result.results.length, 4);
  assert.deepEqual(at(result.results, 0), {
    id: searchResultId('iron_ingot', SCOPE_KEY, '10,64,0'),
    item: 'iron_ingot',
    count: 5,
    containerType: 'chest',
    position: pos(10, 64, 0),
    dimension: 'overworld',
    scopeKey: SCOPE_KEY,
    distance: 10,
    source: 'live',
    status: 'live',
    confidence: 0.9,
    lastVerifiedAt: isoAt(T0),
    containerPosKey: '10,64,0',
    sourceId: 'live_scan',
  });
  const liveC = at(result.results, 1);
  assert.equal(liveC.containerPosKey, '30,64,0');
  assert.equal(liveC.status, 'live');
  assert.equal(liveC.source, 'live');
  assert.equal(liveC.count, 3);
  assert.equal(liveC.containerType, 'barrel');
  assert.equal(liveC.distance, 30);
  const liveF = at(result.results, 2);
  assert.equal(liveF.containerPosKey, '40,64,0');
  assert.equal(liveF.status, 'live');
  assert.equal(liveF.lastVerifiedAt, isoAt(T0));
  const indexedB = at(result.results, 3);
  assert.equal(indexedB.containerPosKey, '20,64,0');
  assert.equal(indexedB.status, 'indexed');
  assert.equal(indexedB.count, 2);

  const scanRequest = at(scanner.requests, 0);
  assert.deepEqual(scanRequest, {
    scopeKey: SCOPE_KEY,
    scope: { serverKey: 'test-server', dimension: 'overworld', worldId: 'World A' },
    item: 'iron_ingot',
    minCount: 1,
    origin: { x: 0, y: 64, z: 0 },
    radius: 50,
    limit: 10,
  });
  assert.equal(at(scanner.contexts, 0).traceId, 'search-service-test');

  assert.equal(index.upsertCalls.length, 1);
  const upserted = index.upsertCalls[0] ?? [];
  assert.equal(upserted.length, 4);
  assert.ok(upserted.every((record) => record.scopeKey === SCOPE_KEY));
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '10,64,0')?.count, 5);
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '10,64,0')?.lastVerifiedAt, isoAt(T0));
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '30,64,0')?.count, 3);
  assert.equal(index.row(SCOPE_KEY, 'gold_ingot', '30,64,0')?.count, 1);
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '40,64,0')?.count, 8);
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '40,64,0')?.lastVerifiedAt, isoAt(T0));
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '50,64,0'), undefined);
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '60,64,0'), undefined);

  /* includeUnloaded=false after a successful live scan keeps only containers
   * confirmed by that scan; cached B was not seen, so it is omitted. */
  const confirmedOnly = await service.search(
    { item: 'iron_ingot', near: { x: 0, y: 64, z: 0 }, radius: 50, limit: 10, includeUnloaded: false },
    ctxOf(),
  );
  assert.deepEqual(
    confirmedOnly.results.map((entry) => [entry.containerPosKey, entry.status]),
    [['10,64,0', 'live'], ['30,64,0', 'live'], ['40,64,0', 'live']],
  );
  assert.equal(confirmedOnly.total, 3);

  /* Without a live scan the same preference keeps every cached candidate. */
  const cacheOnly = await service.search({ item: 'iron_ingot', includeUnloaded: false }, ctxOf());
  assert.deepEqual(
    cacheOnly.results.map((entry) => [entry.containerPosKey, entry.status]),
    [['40,64,0', 'indexed'], ['10,64,0', 'indexed'], ['30,64,0', 'indexed'], ['20,64,0', 'indexed']],
  );

  /* Upsert failure must not hide live hits. */
  const failingIndex = new MemoryContainerIndex();
  failingIndex.failUpsert = new Error('database offline');
  const logger = new RecordingLogger();
  const failingScanner = new FakeScanner();
  failingScanner.rows = [
    indexRecord({ itemId: 'iron_ingot', position: pos(5, 64, 0), count: 6, lastVerifiedAt: isoAt(T0), source: 'live_scan' }),
  ];
  const failingService = createSearchService({
    clock,
    ids: FIXED_IDS,
    index: failingIndex,
    liveScanner: failingScanner,
    logger,
  });
  const liveOnly = await failingService.search(
    { item: 'iron_ingot', near: { x: 0, y: 64, z: 0 }, radius: 20 },
    ctxOf(),
  );
  assert.equal(liveOnly.results.length, 1);
  const liveHit = at(liveOnly.results, 0);
  assert.equal(liveHit.status, 'live');
  assert.equal(liveHit.count, 6);
  assert.ok(liveOnly.warnings.includes(SEARCH_WARNINGS.INDEX_UPSERT_FAILED));
  assert.equal(failingIndex.rows.size, 0);
  const warnEntry = at(logger.warnings(), 0);
  assert.equal(warnEntry.message, 'acquisition.search: container index upsert failed');
  assert.deepEqual(warnEntry.extra, { message: 'database offline' });
});

void test('near origin filters by radius, rounds distances and orders live > indexed', async () => {
  const clock = createFakeClock(T0);
  const index = new MemoryContainerIndex();
  index.seed(
    indexRecord({ itemId: 'iron_ingot', position: pos(1, 64, 0), count: 10, lastVerifiedAt: isoAt(T0 - 30_000) }),
    indexRecord({ itemId: 'iron_ingot', position: pos(100, 64, 0), count: 50, lastVerifiedAt: isoAt(T0 - 30_000) }),
    indexRecord({ itemId: 'iron_ingot', position: pos(2, 64, 0), count: 1, lastVerifiedAt: isoAt(T0 - 600_000) }),
  );
  const scanner = new FakeScanner();
  scanner.rows = [
    indexRecord({ itemId: 'iron_ingot', position: pos(1, 64, 1), count: 1, lastVerifiedAt: isoAt(T0) }),
    indexRecord({ itemId: 'iron_ingot', position: pos(3, 64, 4), count: 2, lastVerifiedAt: isoAt(T0) }),
    indexRecord({ itemId: 'iron_ingot', position: pos(10, 64, 0), count: 1, lastVerifiedAt: isoAt(T0) }),
    indexRecord({ itemId: 'iron_ingot', position: pos(25, 64, 0), count: 5, lastVerifiedAt: isoAt(T0) }),
  ];
  const service = createSearchService({ clock, ids: FIXED_IDS, index, liveScanner: scanner });

  const result = await service.search(
    { item: 'iron_ingot', near: { x: 0, y: 64, z: 0 }, radius: 20 },
    ctxOf(),
  );
  assert.deepEqual(result.origin, { x: 0, y: 64, z: 0 });
  assert.equal(result.radius, 20);
  assert.equal(result.total, 5);
  assert.deepEqual(
    result.results.map((entry) => [entry.status, entry.containerPosKey, entry.distance]),
    [
      ['live', '1,64,1', 1.41],
      ['live', '3,64,4', 5],
      ['live', '10,64,0', 10],
      ['indexed', '1,64,0', 1],
      ['indexed', '2,64,0', 2],
    ],
  );
  assert.equal(at(scanner.requests, 0).radius, 20);
  /* Live scan rows are indexed even when outside the requested radius, but never returned. */
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '25,64,0')?.count, 5);
  assert.ok(result.results.every((entry) => entry.containerPosKey !== '25,64,0'));

  const centerAlias = await service.search(
    { item: 'iron_ingot', center: { x: 0, y: 64, z: 0 }, radius: 2 },
    ctxOf(),
  );
  assert.deepEqual(
    centerAlias.results.map((entry) => entry.containerPosKey),
    ['1,64,1', '1,64,0', '2,64,0'],
  );
});

void test('limit caps results, reports totals and clamps to configured maximum', async () => {
  const clock = createFakeClock(T0);
  const index = new MemoryContainerIndex();
  for (let i = 1; i <= 5; i += 1) {
    index.seed(indexRecord({
      itemId: 'iron_ingot',
      position: pos(i, 64, 0),
      count: i,
      lastVerifiedAt: isoAt(T0 - 10_000),
    }));
  }
  const service = createSearchService({ clock, ids: FIXED_IDS, index });

  const limited = await service.search({ item: 'iron_ingot', limit: 2 }, ctxOf());
  assert.equal(limited.limit, 2);
  assert.equal(limited.results.length, 2);
  assert.equal(limited.total, 5);
  assert.equal(limited.truncated, true);
  assert.deepEqual(limited.results.map((entry) => entry.count), [5, 4]);
  assert.equal(limited.matchedCount, 9);

  const capped = createSearchService({ clock, ids: FIXED_IDS, index, maxResults: 3, defaultLimit: 2 });
  const fromDefault = await capped.search({ item: 'iron_ingot' }, ctxOf());
  assert.equal(fromDefault.limit, 2);
  assert.equal(fromDefault.results.length, 2);
  assert.equal(fromDefault.truncated, true);
  const fromArg = await capped.search({ item: 'iron_ingot', limit: 500 }, ctxOf());
  assert.equal(fromArg.limit, 3);
  assert.equal(fromArg.results.length, 3);
  assert.equal(fromArg.total, 5);
  assert.equal(fromArg.truncated, true);
  assert.deepEqual(fromArg.results.map((entry) => entry.count), [5, 4, 3]);

  const exact = await service.search({ item: 'iron_ingot', limit: 5 }, ctxOf());
  assert.equal(exact.truncated, false);
  assert.equal(exact.results.length, 5);

  const liveDisabled = await service.search({ item: 'iron_ingot', includeIndexed: false }, ctxOf());
  assert.deepEqual(liveDisabled.results, []);
  assert.equal(liveDisabled.indexedCandidates, 0);
});

void test('legacy chest memory supplements the index without duplicating containers', async () => {
  const clock = createFakeClock(T0);
  const index = new MemoryContainerIndex();
  index.seed(
    indexRecord({ itemId: 'iron_ingot', position: pos(10, 64, 0), count: 4, lastVerifiedAt: isoAt(T0 - 30_000), containerType: 'chest' }),
    indexRecord({ itemId: 'iron_ingot', position: pos(20, 64, 0), count: 6, lastVerifiedAt: isoAt(T0 - 30_000), containerType: 'chest' }),
  );
  const memory = new FakeMemoryChests();
  memory.records = [
    { scopeKey: SCOPE_KEY, position: pos(10, 64, 0), containerType: 'chest', counts: { iron_ingot: 9, gold_ingot: 2 }, lastInspectedAt: isoAt(T0 - 60_000), sourceId: 'chest:10,64,0' },
    { scopeKey: SCOPE_KEY, position: pos(30, 64, 0), containerType: 'barrel', counts: { 'minecraft:iron_ingot': 3, stick: 1 }, lastInspectedAt: isoAt(T0 - 60_000), sourceId: 'chest:30,64,0' },
    { scopeKey: SCOPE_KEY, position: pos(40, 64, 0), counts: { iron_ingot: 2 }, lastInspectedAt: isoAt(T0 - 600_000) },
    { scopeKey: 'other|overworld', position: pos(50, 64, 0), counts: { iron_ingot: 1 }, lastInspectedAt: isoAt(T0 - 60_000) },
  ];
  const service = createSearchService({ clock, ids: FIXED_IDS, index, memoryChests: memory });

  const result = await service.search({ item: 'iron_ingot' }, ctxOf());
  assert.equal(result.results.length, 4);
  assert.equal(result.total, 4);
  assert.deepEqual(
    result.results.map((entry) => [entry.containerPosKey, entry.source, entry.status, entry.count]),
    [
      ['20,64,0', 'indexed', 'indexed', 6],
      ['10,64,0', 'mixed', 'indexed', 4],
      ['30,64,0', 'memory', 'indexed', 3],
      ['40,64,0', 'memory', 'indexed', 2],
    ],
  );
  const mixed = at(result.results, 1);
  assert.equal(mixed.containerType, 'chest');
  assert.equal(mixed.lastVerifiedAt, isoAt(T0 - 30_000));
  assert.equal(mixed.sourceId, 'unit_test');
  assert.equal(mixed.confidence, 0.9);
  const memoryHit = at(result.results, 2);
  assert.equal(memoryHit.containerType, 'barrel');
  assert.equal(memoryHit.sourceId, 'chest:30,64,0');
  assert.equal(memoryHit.confidence, 0.5);
  const memoryOld = at(result.results, 3);
  assert.equal(memoryOld.status, 'indexed');
  assert.equal(memoryOld.reason, undefined);
  assert.equal(memoryOld.lastVerifiedAt, isoAt(T0 - 600_000));
  assert.equal(memoryOld.sourceId, 'memory_chests');

  assert.deepEqual(at(memory.queries, 0), {
    scopeKey: SCOPE_KEY,
    scope: { serverKey: 'test-server', dimension: 'overworld', worldId: 'World A' },
    item: 'iron_ingot',
    minCount: 1,
  });
  assert.equal(at(memory.contexts, 0).traceId, 'search-service-test');

  /* Without a live scan, includeUnloaded=false never drops cached memory rows. */
  const withoutLive = await service.search({ item: 'iron_ingot', includeUnloaded: false }, ctxOf());
  assert.deepEqual(
    withoutLive.results.map((entry) => entry.containerPosKey),
    ['20,64,0', '10,64,0', '30,64,0', '40,64,0'],
  );

  const queriesBefore = memory.queries.length;
  const indexCallsBefore = index.searchCalls.length;
  const noIndex = await service.search({ item: 'iron_ingot', includeIndexed: false }, ctxOf());
  assert.deepEqual(noIndex.results, []);
  assert.equal(memory.queries.length, queriesBefore);
  assert.equal(index.searchCalls.length, indexCallsBefore);

  /* Newer memory metadata wins over an older index row for the same container. */
  const olderIndex = new MemoryContainerIndex();
  olderIndex.seed(indexRecord({ itemId: 'iron_ingot', position: pos(10, 64, 0), count: 4, lastVerifiedAt: isoAt(T0 - 600_000), containerType: 'chest' }));
  const freshMemory = new FakeMemoryChests();
  freshMemory.records = [
    { scopeKey: SCOPE_KEY, position: pos(10, 64, 0), containerType: 'chest', counts: { iron_ingot: 9 }, lastInspectedAt: isoAt(T0 - 60_000), sourceId: 'memory:fresh' },
  ];
  const mixedService = createSearchService({ clock, ids: FIXED_IDS, index: olderIndex, memoryChests: freshMemory });
  const mixedResult = await mixedService.search({ item: 'iron_ingot' }, ctxOf());
  const mixedHit = at(mixedResult.results, 0);
  assert.equal(mixedHit.source, 'mixed');
  assert.equal(mixedHit.status, 'indexed');
  assert.equal(mixedHit.count, 9);
  assert.equal(mixedHit.lastVerifiedAt, isoAt(T0 - 60_000));
  assert.equal(mixedHit.sourceId, 'memory:fresh');

  /* Memory failure is isolated from index hits. */
  const failingMemory = new FakeMemoryChests();
  failingMemory.error = new Error('memory offline');
  const logger = new RecordingLogger();
  const withFailingMemory = createSearchService({ clock, ids: FIXED_IDS, index, memoryChests: failingMemory, logger });
  const partial = await withFailingMemory.search({ item: 'iron_ingot' }, ctxOf());
  assert.equal(partial.results.length, 2);
  assert.ok(partial.warnings.includes(SEARCH_WARNINGS.MEMORY_LOOKUP_FAILED));
  assert.equal(at(logger.warnings(), 0).message, 'acquisition.search: legacy chest memory lookup failed');
});

void test('search validates arguments and derives scope exclusively from ctx.identity', async () => {
  const clock = createFakeClock(T0);
  const index = new MemoryContainerIndex();
  index.seed(indexRecord({ itemId: 'iron_ingot', position: pos(1, 64, 0), count: 1, lastVerifiedAt: isoAt(T0) }));
  const service = createSearchService({ clock, ids: FIXED_IDS, index });

  const invalidArgs: readonly unknown[] = [
    {},
    { item: '' },
    { item: '   ' },
    { item: 42 },
    { item: 'iron_ingot', count: 0 },
    { item: 'iron_ingot', count: 0.5 },
    { item: 'iron_ingot', limit: 0 },
    { item: 'iron_ingot', near: { x: 1, y: 2 } },
    { item: 'iron_ingot', near: { x: 1, y: 2, z: 3 }, radius: -1 },
    { item: 'iron_ingot', includeLive: 'yes' },
    { item: 'iron_ingot', scope: 'other-server|overworld' },
    { item: 'iron_ingot', scope: { serverKey: 'other-server', dimension: 'overworld' } },
  ];
  for (const args of invalidArgs) {
    await assert.rejects(service.search(args, ctxOf()), (error: unknown) => isAgentErrorWith(error, CODES.INVALID_ARGS));
  }

  const withScope = await service.search(
    { item: 'iron_ingot', scope: { serverKey: 'Test-Server', dimension: 'minecraft:overworld', worldId: 'World A' } },
    ctxOf(),
  );
  assert.equal(withScope.ok, true);
  assert.equal(withScope.results.length, 1);
  assert.equal(withScope.scope, SCOPE_KEY);
  const withScopeKey = await service.search({ item: 'iron_ingot', scope: SCOPE_KEY }, ctxOf());
  assert.equal(withScopeKey.results.length, 1);

  const nearAndCenter = await service.search(
    { item: 'iron_ingot', near: { x: 1, y: 64, z: 1 }, center: { x: 100, y: 64, z: 100 }, radius: 5 },
    ctxOf(),
  );
  assert.deepEqual(nearAndCenter.origin, { x: 1, y: 64, z: 1 });
  assert.equal(nearAndCenter.results.length, 1);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    service.search({ item: 'iron_ingot' }, ctxOf({ signal: controller.signal })),
    (error: unknown) => isAgentErrorWith(error, CODES.CANCELLED),
  );
  await assert.rejects(
    service.search({ item: 'iron_ingot' }, ctxOf({ deadlineMs: T0 - 1 })),
    (error: unknown) => isAgentErrorWith(error, CODES.TIMEOUT),
  );

  const otherIdentity: SessionIdentity = {
    serverKey: 'test-server',
    host: '127.0.0.1',
    port: 25565,
    dimension: 'the_nether',
  };
  const other = await service.search({ item: 'iron_ingot' }, ctxOf({ identity: otherIdentity }));
  assert.equal(other.scope, 'test-server|the_nether');
  assert.equal(other.dimension, 'the_nether');
  assert.deepEqual(other.results, []);
  assert.equal(other.indexedCandidates, 0);
});

/* -------------------------------------------------------------------------- */
/* Registry & id tests                                                        */
/* -------------------------------------------------------------------------- */

function sampleHandle(id: string, containerPosKey: string, scopeKey: string = SCOPE_KEY): SearchHandle {
  return {
    id,
    item: 'iron_ingot',
    scopeKey,
    containerPosKey,
    position: pos(1, 64, 2),
    count: 1,
    status: 'indexed',
    source: 'indexed',
    dimension: 'overworld',
  };
}

void test('search result ids are deterministic and the registry is bounded with tombstones', () => {
  const id = searchResultId('minecraft:iron_ingot', SCOPE_KEY, '10,64,0');
  assert.equal(id, searchResultId('IRON_INGOT', SCOPE_KEY, '10,64,0'));
  assert.ok(id.startsWith('srch_'));
  assert.notEqual(id, searchResultId('iron_ingot', SCOPE_KEY, '11,64,0'));
  assert.notEqual(id, searchResultId('iron_ingot', SCOPE_KEY, '10,64,1'));
  assert.notEqual(id, searchResultId('gold_ingot', SCOPE_KEY, '10,64,0'));
  assert.notEqual(id, searchResultId('iron_ingot', 'other|overworld', '10,64,0'));

  const registry = new SearchResultRegistry(2);
  registry.register(sampleHandle('a', '1,64,0'));
  registry.register(sampleHandle('b', '2,64,0'));
  assert.equal(registry.size, 2);
  assert.equal(registry.peek('a')?.id, 'a');
  assert.equal(registry.peek('missing'), null);
  assert.equal(registry.wasEvicted('missing'), false);

  /* Resolving refreshes recency: "a" stays, "b" is evicted by "c". */
  assert.equal(registry.resolve('a', SCOPE_KEY)?.id, 'a');
  assert.equal(registry.resolve('a', 'other|overworld'), null);
  registry.register(sampleHandle('c', '3,64,0'));
  assert.equal(registry.size, 2);
  assert.equal(registry.resolve('b'), null);
  assert.equal(registry.wasEvicted('b'), true);
  assert.equal(registry.resolve('a')?.id, 'a');
  assert.equal(registry.resolve('c')?.id, 'c');

  /* Re-registering an evicted id clears its tombstone. */
  registry.register(sampleHandle('b', '2,64,0'));
  assert.equal(registry.wasEvicted('b'), false);
  assert.equal(registry.resolve('b')?.id, 'b');

  registry.clear();
  assert.equal(registry.size, 0);
  assert.equal(registry.wasEvicted('a'), false);
  assert.equal(registry.resolve('b'), null);
});

void test('search ids stay stable across calls, evicted ids return SEARCH_RESULT_STALE and cross-scope ids are hidden', async () => {
  const clock = createFakeClock(T0);
  const index = new MemoryContainerIndex();
  index.seed(
    indexRecord({ itemId: 'iron_ingot', position: pos(10, 64, 0), count: 5, lastVerifiedAt: isoAt(T0 - 1000) }),
    indexRecord({ itemId: 'iron_ingot', position: pos(20, 64, 0), count: 4, lastVerifiedAt: isoAt(T0 - 2000) }),
  );
  const executor = new FakeGetExecutor();
  const service = createSearchService({
    clock,
    ids: FIXED_IDS,
    index,
    getExecutor: executor,
    registryCapacity: 1,
  });

  const first = await service.search({ item: 'iron_ingot', limit: 10 }, ctxOf());
  const firstA = at(first.results, 0);
  const firstB = at(first.results, 1);
  assert.equal(firstA.containerPosKey, '10,64,0');
  assert.equal(firstB.containerPosKey, '20,64,0');
  assert.equal(firstA.id, searchResultId('iron_ingot', SCOPE_KEY, '10,64,0'));
  assert.equal(firstB.id, searchResultId('iron_ingot', SCOPE_KEY, '20,64,0'));

  /* Capacity 1 registers A then B, so A is evicted. */
  const stale = await service.get({ id: firstA.id }, ctxOf());
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, GET_REASONS.SEARCH_RESULT_STALE);
  assert.equal(stale.error, GET_REASONS.SEARCH_RESULT_STALE);
  assert.equal(stale.item, 'iron_ingot');
  assert.equal(stale.requested, 1);
  assert.equal(stale.withdrawn, 0);
  assert.equal(stale.verified, false);
  assert.equal(executor.requests.length, 0);

  const unknown = await service.get({ id: 'srch_does_not_exist' }, ctxOf());
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, GET_REASONS.SEARCH_RESULT_NOT_FOUND);
  assert.equal(unknown.error, GET_REASONS.SEARCH_RESULT_NOT_FOUND);

  const again = await service.search({ item: 'iron_ingot', limit: 10 }, ctxOf());
  const againB = at(again.results, 1);
  assert.equal(againB.id, firstB.id);
  assert.equal(at(again.results, 0).id, firstA.id);

  const otherIdentity: SessionIdentity = { ...IDENTITY, dimension: 'the_end' };
  const crossScope = await service.get({ id: againB.id }, ctxOf({ identity: otherIdentity }));
  assert.equal(crossScope.ok, false);
  assert.equal(crossScope.reason, GET_REASONS.SEARCH_RESULT_NOT_FOUND);
  assert.equal(executor.requests.length, 0);
});

/* -------------------------------------------------------------------------- */
/* Get tests                                                                  */
/* -------------------------------------------------------------------------- */

void test('get by id executes the withdrawal port, verifies it and updates the index', async () => {
  const { service, clock, index, executor, id } = await setupHandle({ count: 5 });

  clock.advance(5000);
  executor.outcome = { ok: true, withdrawn: 2, verified: true, remaining: 3 };
  const result = await service.get({ id, count: 2 }, ctxOf());

  assert.equal(result.ok, true);
  assert.equal(result.action, 'get');
  assert.equal(result.id, id);
  assert.equal(result.item, 'iron_ingot');
  assert.equal(result.requested, 2);
  assert.equal(result.withdrawn, 2);
  assert.equal(result.verified, true);
  assert.equal(result.remaining, 3);
  assert.equal(result.from, '10,64,0');
  assert.deepEqual(result.container, {
    position: pos(10, 64, 0),
    containerPosKey: '10,64,0',
    type: 'chest',
    dimension: 'overworld',
  });
  assert.equal(result.status, 'indexed');
  assert.equal(result.source, 'indexed');
  assert.equal(result.indexUpdated, true);
  assert.equal(result.reason, undefined);
  assert.equal(result.error, undefined);
  assert.equal(result.message, undefined);

  assert.equal(executor.requests.length, 1);
  assert.deepEqual(at(executor.requests, 0), {
    container: { position: pos(10, 64, 0), containerPosKey: '10,64,0', type: 'chest', dimension: 'overworld' },
    item: 'iron_ingot',
    count: 2,
    searchId: id,
    expectedCount: 5,
    status: 'indexed',
    source: 'indexed',
  });
  assert.equal(at(executor.contexts, 0).traceId, 'search-service-test');

  assert.equal(index.upsertCalls.length, 1);
  assert.deepEqual(at(index.upsertCalls, 0), [{
    scopeKey: SCOPE_KEY,
    itemId: 'iron_ingot',
    containerPosKey: '10,64,0',
    count: 3,
    containerType: 'chest',
    containerPos: pos(10, 64, 0),
    lastVerifiedAt: isoAt(T0 + 5000),
    source: 'get_withdraw',
    confidence: 1,
  }]);
  assert.equal(index.deleteCalls.length, 0);
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '10,64,0')?.count, 3);

  /* Default requested count is 1; matching item is allowed with an id. */
  executor.outcome = { ok: true, withdrawn: 1, verified: true, remaining: 2 };
  const defaulted = await service.get({ id, item: 'minecraft:iron_ingot' }, ctxOf());
  assert.equal(defaulted.ok, true);
  assert.equal(defaulted.requested, 1);
  assert.equal(defaulted.withdrawn, 1);
  assert.equal(defaulted.remaining, 2);
  assert.equal(at(executor.requests, 1).count, 1);
  assert.equal(at(executor.requests, 1).expectedCount, 3);
  assert.equal(tinyLatestCount(index), 2);

  /* Mismatched item with an id is rejected before calling the port. */
  const mismatch = await service.get({ id, item: 'gold_ingot' }, ctxOf());
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, GET_REASONS.INVALID_ARGS);
  assert.equal(mismatch.error, GET_REASONS.INVALID_ARGS);
  assert.equal(executor.requests.length, 2);
});

function tinyLatestCount(index: MemoryContainerIndex): number | undefined {
  return index.row(SCOPE_KEY, 'iron_ingot', '10,64,0')?.count;
}

void test('get with zero remaining deletes the index row and old hits are re-verified live', async () => {
  const clock = createFakeClock(T0);
  const index = new MemoryContainerIndex();
  index.seed(
    indexRecord({ itemId: 'iron_ingot', position: pos(10, 64, 0), count: 2, lastVerifiedAt: isoAt(T0 - 30_000), containerType: 'chest' }),
    indexRecord({ itemId: 'iron_ingot', position: pos(20, 64, 0), count: 1, lastVerifiedAt: isoAt(T0 - 600_000), containerType: 'barrel' }),
  );
  const executor = new FakeGetExecutor();
  const service = createSearchService({ clock, ids: FIXED_IDS, index, getExecutor: executor });
  const found = await service.search({ item: 'iron_ingot' }, ctxOf());
  const freshHit = at(found.results, 0);
  const staleHit = at(found.results, 1);
  assert.equal(freshHit.containerPosKey, '10,64,0');
  assert.equal(staleHit.containerPosKey, '20,64,0');
  assert.equal(staleHit.status, 'indexed');
  assert.equal(staleHit.lastVerifiedAt, isoAt(T0 - 600_000));

  executor.outcome = { ok: true, withdrawn: 2, verified: true, remaining: 0 };
  const freshResult = await service.get({ id: freshHit.id, count: 2 }, ctxOf());
  assert.equal(freshResult.ok, true);
  assert.equal(freshResult.remaining, 0);
  assert.equal(freshResult.indexUpdated, true);
  assert.deepEqual(index.deleteCalls[0], {
    scopeKey: SCOPE_KEY,
    itemId: 'iron_ingot',
    containerPosKey: '10,64,0',
  });
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '10,64,0'), undefined);
  assert.equal(index.upsertCalls.length, 0);

  /* A drained handle is invalidated: reusing its id asks for a fresh search. */
  const afterDrain = await service.get({ id: freshHit.id }, ctxOf());
  assert.equal(afterDrain.ok, false);
  assert.equal(afterDrain.reason, GET_REASONS.SEARCH_RESULT_STALE);
  assert.equal(afterDrain.error, GET_REASONS.SEARCH_RESULT_STALE);
  assert.equal(afterDrain.id, freshHit.id);
  assert.equal(afterDrain.item, 'iron_ingot');
  assert.equal(executor.requests.length, 1);

  executor.outcome = { ok: true, withdrawn: 1, verified: true, remaining: 0 };
  const staleResult = await service.get({ id: staleHit.id }, ctxOf());
  assert.equal(staleResult.ok, true);
  assert.equal(staleResult.status, 'indexed');
  assert.equal(staleResult.source, 'indexed');
  assert.equal(at(executor.requests, 1).status, 'indexed');
  assert.equal(at(executor.requests, 1).expectedCount, 1);
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '20,64,0'), undefined);
  assert.equal(index.deleteCalls.length, 2);

  /* Delete failure keeps the verified withdrawal successful with a warning. */
  index.seed(indexRecord({ itemId: 'iron_ingot', position: pos(30, 64, 0), count: 1, lastVerifiedAt: isoAt(T0 - 1000), containerType: 'chest' }));
  const third = await service.search({ item: 'iron_ingot' }, ctxOf());
  const thirdHit = at(third.results, 0);
  assert.equal(thirdHit.containerPosKey, '30,64,0');
  index.failDelete = new Error('delete failed');
  executor.outcome = { ok: true, withdrawn: 1, verified: true, remaining: 0 };
  const partial = await service.get({ id: thirdHit.id }, ctxOf());
  assert.equal(partial.ok, true);
  assert.equal(partial.withdrawn, 1);
  assert.equal(partial.indexUpdated, undefined);
  assert.ok(partial.warnings?.includes(SEARCH_WARNINGS.INDEX_DELETE_FAILED));
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '30,64,0')?.count, 1);
});

void test('get reports shortfalls, unverified withdrawals and port failures without claiming success', async () => {
  {
    const { service, index, executor, id } = await setupHandle({ count: 5 });
    executor.outcome = { ok: true, withdrawn: 2, verified: true, remaining: 3 };
    const result = await service.get({ id, count: 5 }, ctxOf());
    assert.equal(result.ok, false);
    assert.equal(result.requested, 5);
    assert.equal(result.withdrawn, 2);
    assert.equal(result.verified, true);
    assert.equal(result.remaining, 3);
    assert.equal(result.reason, GET_REASONS.QUANTITY_SHORTFALL);
    assert.equal(result.error, GET_REASONS.QUANTITY_SHORTFALL);
    assert.ok(result.message?.includes('Requested 5'));
    assert.equal(result.indexUpdated, true);
    assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '10,64,0')?.count, 3);
  }
  {
    const { service, executor, id } = await setupHandle({ count: 5 });
    executor.outcome = {
      ok: true,
      withdrawn: 2,
      verified: true,
      remaining: 3,
      reason: 'QUANTITY_SHORTFALL',
      error: 'QUANTITY_SHORTFALL',
      message: 'Container only had 2',
    };
    const result = await service.get({ id, count: 5 }, ctxOf());
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'QUANTITY_SHORTFALL');
    assert.equal(result.message, 'Container only had 2');
  }
  {
    const { service, index, executor, id } = await setupHandle({ count: 5 });
    executor.outcome = {
      ok: false,
      withdrawn: 0,
      verified: false,
      reason: 'CONTAINER_PROTECTED',
      error: 'CONTAINER_PROTECTED',
      message: 'protected region',
    };
    const result = await service.get({ id, count: 2 }, ctxOf());
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'CONTAINER_PROTECTED');
    assert.equal(result.error, 'CONTAINER_PROTECTED');
    assert.equal(result.message, 'protected region');
    assert.equal(result.withdrawn, 0);
    assert.equal(result.verified, false);
    assert.equal(result.remaining, undefined);
    assert.equal(result.indexUpdated, undefined);
    assert.equal(index.upsertCalls.length, 0);
    assert.equal(index.deleteCalls.length, 0);
    assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '10,64,0')?.count, 5);
  }
  for (const reason of ['STALE_TARGET', 'TARGET_NOT_FOUND', 'NO_PATH']) {
    const { service, executor, id } = await setupHandle({ count: 5 });
    executor.outcome = { ok: false, withdrawn: 0, verified: false, reason };
    const result = await service.get({ id }, ctxOf());
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason);
    assert.equal(result.error, reason);
    assert.equal(result.message, `Container withdrawal failed: ${reason}`);
  }
  {
    const { service, index, executor, id } = await setupHandle({ count: 5 });
    executor.outcome = { ok: false, withdrawn: 0, verified: false, error: 'WORLD_UNLOADED', message: 'chunk not loaded' };
    const result = await service.get({ id }, ctxOf());
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'WORLD_UNLOADED');
    assert.equal(result.error, 'WORLD_UNLOADED');
    assert.equal(result.message, 'chunk not loaded');
    assert.equal(index.upsertCalls.length, 0);
  }
  {
    const { service, index, executor, id } = await setupHandle({ count: 5 });
    executor.outcome = { ok: true, withdrawn: 3, verified: false, remaining: 2 };
    const result = await service.get({ id, count: 3 }, ctxOf());
    assert.equal(result.ok, false);
    assert.equal(result.reason, GET_REASONS.UNVERIFIED_WITHDRAWAL);
    assert.equal(result.error, GET_REASONS.UNVERIFIED_WITHDRAWAL);
    assert.equal(result.withdrawn, 3);
    assert.equal(result.verified, false);
    assert.equal(result.remaining, 2);
    assert.equal(result.indexUpdated, true);
    assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '10,64,0')?.count, 2);
  }
  {
    const { service, executor, id } = await setupHandle({ count: 5 });
    executor.error = new AgentError('NO_PATH', 'No route to container');
    const result = await service.get({ id }, ctxOf());
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'NO_PATH');
    assert.equal(result.error, 'NO_PATH');
    assert.equal(result.message, 'No route to container');
    assert.equal(result.verified, false);
    assert.equal(result.withdrawn, 0);
  }
  {
    const { service, executor, id } = await setupHandle({ count: 5 });
    executor.error = new AgentError(CODES.ACTION_FAILED, 'Container is protected', { reason: 'CONTAINER_PROTECTED' });
    const result = await service.get({ id }, ctxOf());
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'CONTAINER_PROTECTED');
    assert.equal(result.error, CODES.ACTION_FAILED);
    assert.equal(result.message, 'Container is protected');
  }
  {
    const { service, executor, id } = await setupHandle({ count: 5 });
    executor.handler = () => Promise.reject(Object.assign(new Error('container moved'), { code: 'STALE_TARGET' }));
    const result = await service.get({ id }, ctxOf());
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'STALE_TARGET');
    assert.equal(result.error, 'STALE_TARGET');
    assert.equal(result.message, 'container moved');
  }
  {
    const { service, executor, id } = await setupHandle({ count: 5 });
    executor.handler = () => { throw new Error('synchronous port failure'); };
    const result = await service.get({ id }, ctxOf());
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'ACTION_FAILED');
    assert.equal(result.message, 'synchronous port failure');
  }
});

void test('get supports item/from convenience arguments and resolves item-only via search', async () => {
  const clock = createFakeClock(T0);
  const index = new MemoryContainerIndex();
  index.seed(
    indexRecord({ itemId: 'iron_ingot', position: pos(20, 64, 0), count: 2, lastVerifiedAt: isoAt(T0 - 1000), containerType: 'chest' }),
    indexRecord({ itemId: 'iron_ingot', position: pos(30, 64, 0), count: 9, lastVerifiedAt: isoAt(T0 - 600_000), containerType: 'chest' }),
  );
  const executor = new FakeGetExecutor();
  const service = createSearchService({ clock, ids: FIXED_IDS, index, getExecutor: executor });

  /* from string: floored position, no expected count, no prior index row. */
  executor.outcome = { ok: true, withdrawn: 2, verified: true, remaining: 3 };
  const fromString = await service.get({ item: 'minecraft:IRON_INGOT', from: '10.9,64.2,-3.7', count: 2 }, ctxOf());
  assert.equal(fromString.ok, true);
  assert.equal(fromString.id, undefined);
  assert.equal(fromString.status, undefined);
  assert.equal(fromString.source, undefined);
  assert.equal(fromString.requested, 2);
  assert.equal(fromString.withdrawn, 2);
  assert.equal(fromString.from, '10,64,-4');
  assert.deepEqual(fromString.container, {
    position: pos(10, 64, -4),
    containerPosKey: '10,64,-4',
    dimension: 'overworld',
  });
  assert.deepEqual(at(executor.requests, 0), {
    container: { position: pos(10, 64, -4), containerPosKey: '10,64,-4', dimension: 'overworld' },
    item: 'iron_ingot',
    count: 2,
  });
  assert.equal(fromString.indexUpdated, true);
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '10,64,-4')?.count, 3);

  /* from object position. */
  executor.outcome = { ok: true, withdrawn: 1, verified: true, remaining: 0 };
  const fromObject = await service.get({ item: 'iron_ingot', from: { x: 1, y: 64, z: 2 } }, ctxOf());
  assert.equal(fromObject.ok, true);
  assert.equal(fromObject.from, '1,64,2');
  assert.equal(fromObject.container?.position.x, 1);
  assert.equal(at(executor.requests, 1).count, 1);
  assert.equal(at(executor.requests, 1).expectedCount, undefined);
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '1,64,2'), undefined);

  /* from array position without remaining: verification succeeds, index untouched. */
  const upsertsBefore = index.upsertCalls.length;
  const deletesBefore = index.deleteCalls.length;
  executor.outcome = { ok: true, withdrawn: 1, verified: true };
  const fromArray = await service.get({ item: 'iron_ingot', from: [2, 64, 3] }, ctxOf());
  assert.equal(fromArray.ok, true);
  assert.equal(fromArray.from, '2,64,3');
  assert.equal(fromArray.indexUpdated, undefined);
  assert.equal(index.upsertCalls.length, upsertsBefore);
  assert.equal(index.deleteCalls.length, deletesBefore);

  /* item-only: resolves the top-ranked cached hit (higher count, no age bias)
   * and registers its deterministic id. */
  const itemIndex = new MemoryContainerIndex();
  itemIndex.seed(
    indexRecord({ itemId: 'iron_ingot', position: pos(20, 64, 0), count: 2, lastVerifiedAt: isoAt(T0 - 1000), containerType: 'chest' }),
    indexRecord({ itemId: 'iron_ingot', position: pos(30, 64, 0), count: 9, lastVerifiedAt: isoAt(T0 - 600_000), containerType: 'barrel' }),
  );
  const itemExecutor = new FakeGetExecutor();
  const itemService = createSearchService({ clock, ids: FIXED_IDS, index: itemIndex, getExecutor: itemExecutor });
  itemExecutor.outcome = { ok: true, withdrawn: 1, verified: true, remaining: 8 };
  const itemOnly = await itemService.get({ item: 'iron_ingot' }, ctxOf());
  const expectedId = searchResultId('iron_ingot', SCOPE_KEY, '30,64,0');
  assert.equal(itemOnly.ok, true);
  assert.equal(itemOnly.id, expectedId);
  assert.equal(itemOnly.status, 'indexed');
  assert.equal(itemOnly.source, 'indexed');
  assert.equal(itemOnly.from, '30,64,0');
  assert.equal(itemOnly.container?.type, 'barrel');
  const itemRequest = at(itemExecutor.requests, 0);
  assert.equal(itemRequest.container.containerPosKey, '30,64,0');
  assert.equal(itemRequest.searchId, expectedId);
  assert.equal(itemRequest.expectedCount, 9);
  assert.equal(itemIndex.row(SCOPE_KEY, 'iron_ingot', '30,64,0')?.count, 8);
  assert.equal(itemIndex.row(SCOPE_KEY, 'iron_ingot', '20,64,0')?.count, 2);

  /* item-only without any candidate returns a structured not-found. */
  const diamond = await itemService.get({ item: 'diamond' }, ctxOf());
  assert.equal(diamond.ok, false);
  assert.equal(diamond.reason, GET_REASONS.SEARCH_RESULT_NOT_FOUND);
  assert.equal(diamond.error, GET_REASONS.SEARCH_RESULT_NOT_FOUND);
  assert.ok(diamond.message?.includes('No indexed container holds diamond'));
  assert.equal(itemExecutor.requests.length, 1);
});

void test('get returns structured failures for invalid arguments, missing port and unknown ids', async () => {
  const clock = createFakeClock(T0);
  const index = new MemoryContainerIndex();
  index.seed(indexRecord({ itemId: 'iron_ingot', position: pos(10, 64, 0), count: 5, lastVerifiedAt: isoAt(T0 - 1000), containerType: 'chest' }));
  const executor = new FakeGetExecutor();
  const registry = new SearchResultRegistry();
  const service = createSearchService({ clock, ids: FIXED_IDS, index, getExecutor: executor, registry });
  const found = await service.search({ item: 'iron_ingot' }, ctxOf());
  const id = at(found.results, 0).id;

  const noArgs = await service.get({}, ctxOf());
  assert.equal(noArgs.ok, false);
  assert.equal(noArgs.action, 'get');
  assert.equal(noArgs.reason, GET_REASONS.INVALID_ARGS);
  assert.equal(noArgs.error, GET_REASONS.INVALID_ARGS);
  assert.equal(noArgs.item, '');
  assert.equal(noArgs.requested, 1);
  assert.equal(noArgs.withdrawn, 0);
  assert.equal(noArgs.verified, false);

  const badId = await service.get({ id: 42 }, ctxOf());
  assert.equal(badId.ok, false);
  assert.equal(badId.reason, GET_REASONS.INVALID_ARGS);

  const badCount = await service.get({ item: 'iron_ingot', count: 0 }, ctxOf());
  assert.equal(badCount.ok, false);
  assert.equal(badCount.reason, GET_REASONS.INVALID_ARGS);
  assert.equal(badCount.item, 'iron_ingot');
  assert.equal(badCount.requested, 1);

  const badItem = await service.get({ item: 42 }, ctxOf());
  assert.equal(badItem.ok, false);
  assert.equal(badItem.reason, GET_REASONS.INVALID_ARGS);

  const badFrom = await service.get({ item: 'iron_ingot', from: 'not-a-position' }, ctxOf());
  assert.equal(badFrom.ok, false);
  assert.equal(badFrom.reason, GET_REASONS.INVALID_ARGS);

  const badFromShape = await service.get({ item: 'iron_ingot', from: [1, 2] }, ctxOf());
  assert.equal(badFromShape.ok, false);
  assert.equal(badFromShape.reason, GET_REASONS.INVALID_ARGS);

  const unknownId = await service.get({ id: 'srch_unknown' }, ctxOf());
  assert.equal(unknownId.ok, false);
  assert.equal(unknownId.reason, GET_REASONS.SEARCH_RESULT_NOT_FOUND);

  const wrongScope = await service.get({ id, scope: 'other-server|overworld' }, ctxOf());
  assert.equal(wrongScope.ok, false);
  assert.equal(wrongScope.reason, GET_REASONS.INVALID_ARGS);

  assert.equal(executor.requests.length, 0);

  const withoutPort = createSearchService({ clock, ids: FIXED_IDS, index, registry });
  const noPort = await withoutPort.get({ id }, ctxOf());
  assert.equal(noPort.ok, false);
  assert.equal(noPort.reason, GET_REASONS.GET_PORT_UNAVAILABLE);
  assert.equal(noPort.error, GET_REASONS.GET_PORT_UNAVAILABLE);
  assert.equal(noPort.id, id);
  assert.equal(noPort.item, 'iron_ingot');
  assert.equal(noPort.requested, 1);
  assert.equal(noPort.withdrawn, 0);
  assert.equal(noPort.verified, false);
  assert.equal(noPort.from, '10,64,0');
  assert.deepEqual(noPort.container, {
    position: pos(10, 64, 0),
    containerPosKey: '10,64,0',
    type: 'chest',
    dimension: 'overworld',
  });
  assert.equal(noPort.status, 'indexed');
  assert.equal(noPort.source, 'indexed');

  const directNoPort = await withoutPort.get({ item: 'iron_ingot', from: '1,64,2' }, ctxOf());
  assert.equal(directNoPort.ok, false);
  assert.equal(directNoPort.reason, GET_REASONS.GET_PORT_UNAVAILABLE);
  assert.equal(directNoPort.from, '1,64,2');
});

void test('get enforces cancellation and deadlines without throwing', async () => {
  {
    const { service, executor, id } = await setupHandle({ count: 5 });
    const controller = new AbortController();
    controller.abort();
    const result = await service.get({ id }, ctxOf({ signal: controller.signal }));
    assert.equal(result.ok, false);
    assert.equal(result.reason, GET_REASONS.CANCELLED);
    assert.equal(result.error, GET_REASONS.CANCELLED);
    assert.equal(result.withdrawn, 0);
    assert.equal(result.from, '10,64,0');
    assert.equal(executor.requests.length, 0);
  }
  {
    const { service, index, executor, id } = await setupHandle({ count: 5 });
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolveStarted) => { markStarted = resolveStarted; });
    executor.handler = () => {
      markStarted?.();
      return NEVER;
    };
    const controller = new AbortController();
    const pending = service.get({ id }, ctxOf({ signal: controller.signal }));
    await started;
    assert.equal(executor.requests.length, 1);
    controller.abort();
    const cancelled = await pending;
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.reason, GET_REASONS.CANCELLED);
    assert.equal(cancelled.error, GET_REASONS.CANCELLED);
    assert.equal(cancelled.requested, 1);
    assert.equal(cancelled.from, '10,64,0');
    assert.equal(index.upsertCalls.length, 0);
    assert.equal(index.deleteCalls.length, 0);
  }
  {
    const { service, executor, id } = await setupHandle({ count: 5 });
    const expired = await service.get({ id }, ctxOf({ deadlineMs: T0 - 1 }));
    assert.equal(expired.ok, false);
    assert.equal(expired.reason, GET_REASONS.TIMEOUT);
    assert.equal(expired.error, GET_REASONS.TIMEOUT);
    assert.equal(executor.requests.length, 0);
  }
  {
    const clock = createSystemClock();
    const index = new MemoryContainerIndex();
    index.seed(indexRecord({ itemId: 'iron_ingot', position: pos(10, 64, 0), count: 5, lastVerifiedAt: new Date().toISOString() }));
    const executor = new FakeGetExecutor();
    executor.handler = () => NEVER;
    const service = createSearchService({ clock, ids: FIXED_IDS, index, getExecutor: executor });
    const found = await service.search({ item: 'iron_ingot' }, ctxOf());
    const id = at(found.results, 0).id;
    const timedOut = await service.get({ id }, ctxOf({ deadlineMs: Date.now() + 25 }));
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.reason, GET_REASONS.TIMEOUT);
    assert.equal(timedOut.error, GET_REASONS.TIMEOUT);
    assert.equal(timedOut.withdrawn, 0);
    assert.equal(executor.requests.length, 1);
  }
});

void test('get decrements the index from a known handle count when the port omits remaining', async () => {
  const { service, clock, index, executor, id } = await setupHandle({ count: 5 });
  clock.advance(1000);
  executor.outcome = { ok: true, withdrawn: 2, verified: true };
  const result = await service.get({ id, count: 2 }, ctxOf());
  assert.equal(result.ok, true);
  assert.equal(result.remaining, undefined);
  assert.equal(result.indexUpdated, true);
  assert.deepEqual(at(index.upsertCalls, 0), [{
    scopeKey: SCOPE_KEY,
    itemId: 'iron_ingot',
    containerPosKey: '10,64,0',
    count: 3,
    containerType: 'chest',
    containerPos: pos(10, 64, 0),
    lastVerifiedAt: isoAt(T0 - 30_000),
    source: 'get_withdraw_estimated',
    confidence: 0.5,
  }]);
  assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '10,64,0')?.count, 3);

  /* Old handle timestamps are preserved as metadata when decrementing. */
  const staleSetup = await setupHandle({ count: 4, lastVerifiedAt: isoAt(T0 - 600_000) });
  staleSetup.executor.outcome = { ok: true, withdrawn: 4, verified: true };
  const staleResult = await staleSetup.service.get({ id: staleSetup.id, count: 4 }, ctxOf());
  assert.equal(staleResult.ok, true);
  assert.equal(staleSetup.index.row(SCOPE_KEY, 'iron_ingot', '10,64,0'), undefined);
  assert.deepEqual(staleSetup.index.deleteCalls, [{
    scopeKey: SCOPE_KEY,
    itemId: 'iron_ingot',
    containerPosKey: '10,64,0',
  }]);

  /* Estimated decrement that lands on zero deletes the row. */
  const zeroSetup = await setupHandle({ count: 2 });
  zeroSetup.executor.outcome = { ok: true, withdrawn: 2, verified: true };
  const drained = await zeroSetup.service.get({ id: zeroSetup.id, count: 2 }, ctxOf());
  assert.equal(drained.ok, true);
  assert.equal(drained.indexUpdated, true);
  assert.equal(zeroSetup.index.deleteCalls.length, 1);
  assert.equal(zeroSetup.index.upsertCalls.length, 0);

  /* Upsert failure after a verified withdrawal is reported as a warning only. */
  const failingSetup = await setupHandle({ count: 5 });
  failingSetup.index.failUpsert = new Error('disk full');
  failingSetup.executor.outcome = { ok: true, withdrawn: 1, verified: true, remaining: 4 };
  const logged = await failingSetup.service.get({ id: failingSetup.id }, ctxOf());
  assert.equal(logged.ok, true);
  assert.equal(logged.withdrawn, 1);
  assert.equal(logged.indexUpdated, undefined);
  assert.ok(logged.warnings?.includes(SEARCH_WARNINGS.INDEX_UPSERT_FAILED));
  assert.equal(failingSetup.index.row(SCOPE_KEY, 'iron_ingot', '10,64,0')?.count, 5);
});

void test('port failures are isolated during live scan and index lookup', async () => {
  const clock = createFakeClock(T0);

  /* Index lookup fails, live scan still works and feeds the index. */
  {
    const index = new MemoryContainerIndex();
    index.failSearch = new Error('index unavailable');
    const scanner = new FakeScanner();
    scanner.rows = [indexRecord({ itemId: 'iron_ingot', position: pos(5, 64, 0), count: 2, lastVerifiedAt: isoAt(T0) })];
    const logger = new RecordingLogger();
    const service = createSearchService({ clock, ids: FIXED_IDS, index, liveScanner: scanner, logger });
    const result = await service.search({ item: 'iron_ingot', near: { x: 0, y: 64, z: 0 }, radius: 20 }, ctxOf());
    assert.equal(result.indexedCandidates, 0);
    assert.equal(result.liveScanned, 1);
    assert.equal(result.results.length, 1);
    assert.equal(at(result.results, 0).status, 'live');
    assert.equal(at(result.results, 0).count, 2);
    assert.ok(result.warnings.includes(SEARCH_WARNINGS.INDEX_LOOKUP_FAILED));
    assert.equal(index.upsertCalls.length, 1);
    assert.equal(index.row(SCOPE_KEY, 'iron_ingot', '5,64,0')?.count, 2);
    assert.equal(at(logger.warnings(), 0).message, 'acquisition.search: container index lookup failed');
  }

  /* Live scanner failure leaves indexed hits intact. */
  {
    const index = new MemoryContainerIndex();
    index.seed(indexRecord({ itemId: 'iron_ingot', position: pos(10, 64, 0), count: 4, lastVerifiedAt: isoAt(T0 - 1000) }));
    const scanner = new FakeScanner();
    scanner.error = new Error('chunk scan exploded');
    const logger = new RecordingLogger();
    const service = createSearchService({ clock, ids: FIXED_IDS, index, liveScanner: scanner, logger });
    const result = await service.search({ item: 'iron_ingot', near: { x: 0, y: 64, z: 0 }, radius: 20 }, ctxOf());
    assert.equal(result.results.length, 1);
    const hit = at(result.results, 0);
    assert.equal(hit.status, 'indexed');
    assert.equal(hit.count, 4);
    assert.equal(result.liveScanned, 0);
    assert.ok(result.warnings.includes(SEARCH_WARNINGS.LIVE_SCAN_FAILED));
    assert.equal(result.warnings.includes(SEARCH_WARNINGS.INDEX_UPSERT_FAILED), false);
    assert.equal(at(logger.warnings(), 0).message, 'acquisition.search: live container scan failed');
  }

  /* Upsert failure after live scan still returns live hits. */
  {
    const index = new MemoryContainerIndex();
    index.failUpsert = new Error('write failed');
    const scanner = new FakeScanner();
    scanner.rows = [indexRecord({ itemId: 'iron_ingot', position: pos(5, 64, 0), count: 2, lastVerifiedAt: isoAt(T0) })];
    const service = createSearchService({ clock, ids: FIXED_IDS, index, liveScanner: scanner });
    const result = await service.search({ item: 'iron_ingot', near: { x: 0, y: 64, z: 0 }, radius: 20 }, ctxOf());
    assert.equal(result.results.length, 1);
    assert.equal(at(result.results, 0).status, 'live');
    assert.ok(result.warnings.includes(SEARCH_WARNINGS.INDEX_UPSERT_FAILED));
    assert.equal(index.rows.size, 0);
  }
});
