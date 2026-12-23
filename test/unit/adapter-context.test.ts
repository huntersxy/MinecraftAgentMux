import test from 'node:test';
import assert from 'node:assert/strict';

import type {
  ClockPort,
  EnvPort,
  HttpClientPort,
  HttpRequestInit,
  HttpResponsePort,
  LoggerPort,
} from '../../src/ports/index.ts';
import {
  createCompatContextAdapter,
  createUnavailableCompatContextAdapter,
} from '../../src/runtime/adapters/compat-context.ts';

const PLAYER_UUID = '12345678-1234-1234-1234-123456789abc';
const BASE_URL = 'http://127.0.0.1:25595';
const SERVER_TIME = 1_767_225_600_000;
const OBSERVED_AT = 1_767_225_600_125;
const EVENT_BASE_AT = 1_767_225_600_000;

class FakeClock implements ClockPort {
  private currentMs: number;

  constructor(startMs: number) {
    this.currentMs = startMs;
  }

  nowMs(): number {
    return this.currentMs;
  }

  nowIso(): string {
    return new Date(this.currentMs).toISOString();
  }

  advance(ms: number): void {
    this.currentMs += ms;
  }
}

class FakeEnv implements EnvPort {
  private readonly values: ReadonlyMap<string, string>;

  constructor(values: Record<string, string> = {}) {
    this.values = new Map<string, string>(Object.entries(values));
  }

  get(name: string): string | undefined {
    return this.values.get(name);
  }
}

interface RecordedRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly timeoutMs?: number;
}

type HttpHandler = (url: string, init: HttpRequestInit | undefined) => Promise<HttpResponsePort> | HttpResponsePort;

class RecordingHttp implements HttpClientPort {
  readonly calls: RecordedRequest[] = [];
  private readonly handler: HttpHandler;

  constructor(handler: HttpHandler) {
    this.handler = handler;
  }

  fetch(url: string, init?: HttpRequestInit): Promise<HttpResponsePort> {
    this.calls.push({
      url,
      ...(init?.method !== undefined ? { method: init.method } : {}),
      ...(init?.headers !== undefined ? { headers: init.headers } : {}),
      ...(init?.timeoutMs !== undefined ? { timeoutMs: init.timeoutMs } : {}),
    });
    return Promise.resolve(this.handler(url, init));
  }
}

interface StubResponseOptions {
  readonly status?: number;
  readonly jsonError?: Error;
}

function stubResponse(body: unknown, options: StubResponseOptions = {}): HttpResponsePort {
  const status = options.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: (): Promise<ArrayBuffer> => Promise.resolve(new ArrayBuffer(0)),
    text: (): Promise<string> => Promise.resolve(JSON.stringify(body)),
    json: (): Promise<unknown> => options.jsonError !== undefined
      ? Promise.reject(options.jsonError)
      : Promise.resolve(body),
  };
}

function createTestLogger(): { readonly logger: LoggerPort; readonly debugMessages: string[] } {
  const debugMessages: string[] = [];
  return {
    debugMessages,
    logger: {
      debug: (message: string): void => {
        debugMessages.push(message);
      },
      info: (message: string): void => {
        debugMessages.push(message);
      },
      warn: (message: string): void => {
        debugMessages.push(message);
      },
      error: (message: string): void => {
        debugMessages.push(message);
      },
    },
  };
}

function capabilitiesPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    source: 'adapter-mod',
    ok: true,
    protocolVersion: '1',
    modVersion: '0.5.0-context',
    adapter: 'minecraftagentmux-compat',
    capabilities: ['player.snapshot', 'player.events', 'world.attribution'],
    eventEpoch: 'epoch-1',
    eventCursor: { firstSeq: 1, latestSeq: 42, maxLimit: 500 },
    eventTypes: ['player_joined', 'block_placed', 'block_broken', 'crafted', 'death'],
    supports: {
      snapshot: true,
      events: true,
      inventory: false,
      exposeInventory: false,
      worldAttribution: true,
      allowlistConfigured: false,
      eventBufferSize: 2048,
    },
    ...overrides,
  };
}

function snapshotPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    source: 'adapter-mod',
    ok: true,
    player: { uuid: PLAYER_UUID, name: 'Owner' },
    position: { x: -12.5, y: 64, z: 300.25 },
    dimension: 'minecraft:overworld',
    health: 17.5,
    maxHealth: 20,
    food: 14,
    saturation: 2.5,
    xpLevel: 7,
    gameMode: 'survival',
    sleeping: false,
    vehicle: null,
    selectedHotbarSlot: 3,
    heldItem: {
      id: 'minecraft:iron_pickaxe',
      name: 'minecraft:iron_pickaxe',
      count: 1,
      slot: 3,
      damage: 12,
      maxDamage: 250,
    },
    offhand: { id: 'minecraft:torch', name: 'minecraft:torch', count: 16, slot: 40 },
    armor: [
      { slot: 'feet', id: 'minecraft:iron_boots', name: 'minecraft:iron_boots', count: 1 },
      { slot: 'chest', id: 'minecraft:iron_chestplate', name: 'minecraft:iron_chestplate', count: 1 },
    ],
    inventory: {
      summaryOnly: false,
      slots: [
        { slot: 0, id: 'minecraft:oak_log', name: 'minecraft:oak_log', count: 12, damage: 0, maxDamage: 0 },
        { slot: 40, id: 'minecraft:torch', name: 'minecraft:torch', count: 16 },
      ],
      totalSlots: 41,
      usedSlots: 2,
      itemCount: 28,
    },
    timestamp: { serverTime: SERVER_TIME, observedAt: OBSERVED_AT },
    at: OBSERVED_AT,
    ...overrides,
  };
}

function playerEvent(
  seq: number,
  type: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    seq,
    at: EVENT_BASE_AT + seq * 1_000,
    type,
    player: { uuid: PLAYER_UUID, name: 'Owner' },
    position: { x: 10.5, y: 64, z: -3 },
    dimension: 'minecraft:overworld',
    ...overrides,
  };
}

function eventsPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    source: 'adapter-mod',
    ok: true,
    epoch: 'epoch-1',
    events: [
      playerEvent(42, 'block_placed', { block: { x: 10, y: 64, z: -3, name: 'minecraft:oak_planks' } }),
      playerEvent(43, 'crafted', {
        item: { id: 'minecraft:crafting_table', name: 'minecraft:crafting_table', count: 1 },
        payload: { slotCount: 1 },
      }),
    ],
    nextSeq: 44,
    latestSeq: 43,
    earliestSeq: 1,
    hasMore: false,
    truncated: false,
    ...overrides,
  };
}

void test('without a configured endpoint the adapter stays unavailable and sends no HTTP', async (): Promise<void> => {
  const clock = new FakeClock(1_000);
  const { logger, debugMessages } = createTestLogger();
  const http = new RecordingHttp(() => {
    throw new Error('HTTP must not be called');
  });
  const adapter = createCompatContextAdapter({ http, clock, env: new FakeEnv(), logger });

  const status = await adapter.availability();
  assert.equal(status.available, false);
  assert.equal(status.reason, 'not-configured');
  assert.deepEqual(status.capabilities, []);
  assert.equal(status.endpoint, undefined);
  assert.equal(await adapter.getCapabilities(), null);
  assert.equal(await adapter.getPlayerSnapshot({ name: 'Owner' }), null);

  const events = await adapter.getPlayerEvents({ since: 7 });
  assert.deepEqual(events, {
    schemaVersion: 1,
    source: 'adapter-mod',
    events: [],
    nextSeq: 7,
    hasMore: false,
  });
  assert.equal((await adapter.getPlayerEvents()).nextSeq, 1);
  assert.equal(await adapter.ping?.(), false);
  assert.equal(http.calls.length, 0);
  assert.equal(debugMessages.length, 0);

  const second = await adapter.availability();
  assert.equal(second.available, false);
  assert.equal(http.calls.length, 0);
});

void test('createUnavailableCompatContextAdapter is stable and performs no I/O', async (): Promise<void> => {
  const adapter = createUnavailableCompatContextAdapter('not-configured');
  const status = await adapter.availability();
  assert.equal(status.available, false);
  assert.equal(status.reason, 'not-configured');
  assert.deepEqual(status.capabilities, []);
  assert.equal(await adapter.getCapabilities(), null);
  assert.equal(await adapter.getPlayerSnapshot({ name: 'Owner' }), null);
  assert.deepEqual(await adapter.getPlayerEvents({ since: 12, limit: 5 }), {
    schemaVersion: 1,
    source: 'adapter-mod',
    events: [],
    nextSeq: 12,
    hasMore: false,
  });
  assert.equal((await adapter.getPlayerEvents()).nextSeq, 1);
  assert.equal(await adapter.ping?.(), false);
});

void test('unreachable endpoint degrades, caches the failure and retries only after TTL', async (): Promise<void> => {
  const clock = new FakeClock(1_000);
  const { logger, debugMessages } = createTestLogger();
  const http = new RecordingHttp(() => Promise.reject(new Error('connect ECONNREFUSED')));
  const adapter = createCompatContextAdapter({
    http,
    clock,
    baseUrl: BASE_URL,
    timeoutMs: 50,
    cacheTtlMs: 1_000,
    logger,
  });

  const status = await adapter.availability();
  assert.equal(status.available, false);
  assert.equal(status.reason, 'unreachable');
  assert.equal(status.endpoint, BASE_URL);
  assert.equal(http.calls.length, 1);
  const firstCall = http.calls[0];
  assert.ok(firstCall);
  assert.equal(firstCall.url, `${BASE_URL}/context/v1/capabilities`);
  assert.equal(firstCall.method, 'GET');
  assert.equal(firstCall.timeoutMs, 50);
  assert.equal(firstCall.headers?.['accept'], 'application/json');

  assert.equal(await adapter.getCapabilities(), null);
  assert.equal(await adapter.getPlayerSnapshot({ name: 'Owner' }), null);
  const events = await adapter.getPlayerEvents({ since: 9 });
  assert.equal(events.nextSeq, 9);
  assert.equal(events.events.length, 0);
  assert.equal(http.calls.length, 1);

  assert.equal((await adapter.availability()).available, false);
  clock.advance(999);
  assert.equal(await adapter.getCapabilities(), null);
  assert.equal(http.calls.length, 1);

  clock.advance(2);
  const retried = await adapter.availability();
  assert.equal(retried.available, false);
  assert.equal(retried.reason, 'unreachable');
  assert.equal(http.calls.length, 2);
  assert.ok(debugMessages.some((message) => message.includes('unreachable')));
});

void test('v1 endpoints, request parameters and normalized records match the compat-mod contract', async (): Promise<void> => {
  const clock = new FakeClock(10_000);
  const http = new RecordingHttp((url: string) => {
    if (url.endsWith('/context/v1/capabilities')) {
      return stubResponse(capabilitiesPayload({ futureField: 'ignored' }));
    }
    if (url.includes('/context/v1/players/')) {
      return stubResponse(snapshotPayload({ futureField: { nested: true } }));
    }
    if (url.includes('/context/v1/events?')) {
      return stubResponse(eventsPayload());
    }
    return stubResponse({ unexpected: url }, { status: 404 });
  });
  const adapter = createCompatContextAdapter({
    http,
    clock,
    baseUrl: `${BASE_URL}/`,
    env: new FakeEnv({ MC_AGENT_ADAPTER_CONTEXT_URL: 'http://ignored.test:1' }),
  });

  const status = await adapter.availability();
  assert.equal(status.available, true);
  assert.equal(status.reason, undefined);
  assert.deepEqual(status.capabilities, ['player.snapshot', 'player.events', 'world.attribution']);
  assert.equal(status.endpoint, BASE_URL);
  assert.equal(status.schemaVersion, 1);
  assert.equal(status.protocolVersion, 1);
  assert.equal(status.modVersion, '0.5.0-context');

  const capabilities = await adapter.getCapabilities();
  assert.ok(capabilities);
  assert.equal(capabilities.schemaVersion, 1);
  assert.equal(capabilities.source, 'adapter-mod');
  assert.equal(capabilities.protocolVersion, 1);
  assert.equal(capabilities.modVersion, '0.5.0-context');
  assert.equal(capabilities.adapter, 'minecraftagentmux-compat');
  assert.equal(capabilities.eventEpoch, 'epoch-1');
  assert.deepEqual(capabilities.eventCursor, { firstSeq: 1, latestSeq: 42, maxLimit: 500 });
  assert.deepEqual(capabilities.eventTypes, ['player_joined', 'block_placed', 'block_broken', 'crafted', 'death']);
  const supports = capabilities.supports;
  assert.ok(supports);
  assert.equal(supports.inventory, false);
  assert.equal(supports.exposeInventory, false);
  assert.equal(supports.worldAttribution, true);
  assert.equal(supports.eventBufferSize, 2048);
  assert.equal(http.calls.length, 1);

  const snapshot = await adapter.getPlayerSnapshot({ uuid: PLAYER_UUID.toUpperCase(), name: 'Owner' });
  assert.ok(snapshot);
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.source, 'adapter-mod');
  assert.deepEqual(snapshot.player, { uuid: PLAYER_UUID, name: 'Owner' });
  assert.deepEqual(snapshot.position, { x: -12.5, y: 64, z: 300.25 });
  assert.equal(snapshot.dimension, 'minecraft:overworld');
  assert.equal(snapshot.health, 17.5);
  assert.equal(snapshot.maxHealth, 20);
  assert.equal(snapshot.food, 14);
  assert.equal(snapshot.saturation, 2.5);
  assert.equal(snapshot.xpLevel, 7);
  assert.equal(snapshot.gameMode, 'survival');
  assert.equal(snapshot.sleeping, false);
  assert.equal(snapshot.vehicle, null);
  assert.equal(snapshot.selectedHotbarSlot, 3);
  assert.deepEqual(snapshot.heldItem, {
    id: 'minecraft:iron_pickaxe',
    count: 1,
    name: 'minecraft:iron_pickaxe',
    slot: 3,
    damage: 12,
    maxDamage: 250,
  });
  assert.deepEqual(snapshot.offhand, {
    id: 'minecraft:torch',
    count: 16,
    name: 'minecraft:torch',
    slot: 40,
  });
  assert.deepEqual(snapshot.armor, [
    { slot: 'feet', id: 'minecraft:iron_boots', count: 1, name: 'minecraft:iron_boots' },
    { slot: 'chest', id: 'minecraft:iron_chestplate', count: 1, name: 'minecraft:iron_chestplate' },
  ]);
  assert.deepEqual(snapshot.inventory, {
    summaryOnly: false,
    slots: [
      { id: 'minecraft:oak_log', count: 12, name: 'minecraft:oak_log', slot: 0, damage: 0, maxDamage: 0 },
      { id: 'minecraft:torch', count: 16, name: 'minecraft:torch', slot: 40 },
    ],
    totalSlots: 41,
    usedSlots: 2,
    itemCount: 28,
  });
  assert.deepEqual(snapshot.timestamp, { serverTime: SERVER_TIME, observedAt: OBSERVED_AT });
  assert.equal(http.calls.length, 2);
  const snapshotCall = http.calls[1];
  assert.ok(snapshotCall);
  assert.equal(snapshotCall.url, `${BASE_URL}/context/v1/players/${PLAYER_UUID}/snapshot`);
  assert.equal(snapshotCall.method, 'GET');
  assert.equal(snapshotCall.timeoutMs, 4_000);
  assert.equal(snapshotCall.headers?.['accept'], 'application/json');

  const byName = await adapter.getPlayerSnapshot({ name: 'Owner' });
  assert.ok(byName);
  assert.deepEqual(byName.player, { uuid: PLAYER_UUID, name: 'Owner' });
  assert.equal(http.calls.length, 3);
  const byNameCall = http.calls[2];
  assert.ok(byNameCall);
  assert.equal(byNameCall.url, `${BASE_URL}/context/v1/players/Owner/snapshot`);

  const batch = await adapter.getPlayerEvents({ since: 41, limit: 2 });
  assert.equal(batch.schemaVersion, 1);
  assert.equal(batch.source, 'adapter-mod');
  assert.equal(batch.nextSeq, 44);
  assert.equal(batch.hasMore, false);
  assert.equal(batch.epoch, 'epoch-1');
  assert.equal(batch.latestSeq, 43);
  assert.equal(batch.earliestSeq, 1);
  assert.equal(batch.truncated, false);
  assert.equal(batch.events.length, 2);
  const firstEvent = batch.events[0];
  const secondEvent = batch.events[1];
  assert.ok(firstEvent);
  assert.ok(secondEvent);
  assert.equal(firstEvent.schemaVersion, 1);
  assert.equal(firstEvent.source, 'adapter-mod');
  assert.equal(firstEvent.seq, 42);
  assert.equal(firstEvent.at, EVENT_BASE_AT + 42_000);
  assert.equal(firstEvent.type, 'block_placed');
  assert.deepEqual(firstEvent.player, { uuid: PLAYER_UUID, name: 'Owner' });
  assert.equal(firstEvent.dimension, 'minecraft:overworld');
  assert.deepEqual(firstEvent.position, { x: 10.5, y: 64, z: -3 });
  assert.deepEqual(firstEvent.block, {
    x: 10,
    y: 64,
    z: -3,
    id: 'minecraft:oak_planks',
    dimension: 'minecraft:overworld',
  });
  assert.equal(secondEvent.seq, 43);
  assert.equal(secondEvent.type, 'crafted');
  assert.deepEqual(secondEvent.item, {
    id: 'minecraft:crafting_table',
    count: 1,
    name: 'minecraft:crafting_table',
  });
  assert.deepEqual(secondEvent.payload, { slotCount: 1 });
  assert.equal(http.calls.length, 4);
  const eventsCall = http.calls[3];
  assert.ok(eventsCall);
  assert.equal(eventsCall.url, `${BASE_URL}/context/v1/events?since=41&limit=2`);
  assert.equal(eventsCall.method, 'GET');
  assert.equal(eventsCall.timeoutMs, 4_000);
  assert.equal(eventsCall.headers?.['accept'], 'application/json');

  const defaultBatch = await adapter.getPlayerEvents();
  assert.equal(http.calls.length, 5);
  const defaultCall = http.calls[4];
  assert.ok(defaultCall);
  assert.equal(defaultCall.url, `${BASE_URL}/context/v1/events?since=1&limit=100`);
  assert.equal(defaultBatch.nextSeq, 44);

  const clampedBatch = await adapter.getPlayerEvents({ since: 44, limit: 9_999 });
  assert.equal(http.calls.length, 6);
  const clampedCall = http.calls[5];
  assert.ok(clampedCall);
  assert.equal(clampedCall.url, `${BASE_URL}/context/v1/events?since=44&limit=500`);
  assert.deepEqual(clampedBatch.events, []);
  assert.equal(clampedBatch.nextSeq, 44);
  assert.equal(clampedBatch.hasMore, false);
});

void test('undeclared capabilities skip endpoints and invalid player references never reach HTTP', async (): Promise<void> => {
  const snapshotOnlyHttp = new RecordingHttp((url: string) => {
    if (url.endsWith('/context/v1/capabilities')) {
      return stubResponse(capabilitiesPayload({ capabilities: ['player.snapshot'] }));
    }
    if (url.includes('/context/v1/players/')) return stubResponse(snapshotPayload());
    throw new Error(`unexpected request ${url}`);
  });
  const snapshotOnly = createCompatContextAdapter({
    http: snapshotOnlyHttp,
    clock: new FakeClock(0),
    baseUrl: BASE_URL,
  });
  assert.deepEqual(await snapshotOnly.getPlayerEvents({ since: 5 }), {
    schemaVersion: 1,
    source: 'adapter-mod',
    events: [],
    nextSeq: 5,
    hasMore: false,
  });
  assert.equal((await snapshotOnly.getPlayerEvents()).nextSeq, 1);
  assert.equal(snapshotOnlyHttp.calls.length, 1);
  assert.equal(snapshotOnlyHttp.calls[0]?.url, `${BASE_URL}/context/v1/capabilities`);

  const eventsOnlyHttp = new RecordingHttp((url: string) => {
    if (url.endsWith('/context/v1/capabilities')) {
      return stubResponse(capabilitiesPayload({ capabilities: ['player.events'] }));
    }
    throw new Error(`unexpected request ${url}`);
  });
  const eventsOnly = createCompatContextAdapter({
    http: eventsOnlyHttp,
    clock: new FakeClock(0),
    baseUrl: BASE_URL,
  });
  assert.equal(await eventsOnly.getPlayerSnapshot({ name: 'Owner' }), null);
  assert.equal(eventsOnlyHttp.calls.length, 1);
  assert.equal(eventsOnlyHttp.calls[0]?.url, `${BASE_URL}/context/v1/capabilities`);

  const localOnlyHttp = new RecordingHttp(() => {
    throw new Error('HTTP must not be called for invalid input');
  });
  const localOnly = createCompatContextAdapter({
    http: localOnlyHttp,
    clock: new FakeClock(0),
    baseUrl: BASE_URL,
  });
  assert.equal(await localOnly.getPlayerSnapshot({}), null);
  assert.equal(await localOnly.getPlayerSnapshot({ uuid: 'not-a-uuid' }), null);
  assert.equal(await localOnly.getPlayerSnapshot({ name: '../escape' }), null);
  assert.equal(await localOnly.getPlayerSnapshot({ name: 'Owner/other' }), null);
  assert.deepEqual(await localOnly.getPlayerEvents({ since: -1 }), {
    schemaVersion: 1,
    source: 'adapter-mod',
    events: [],
    nextSeq: 1,
    hasMore: false,
  });
  assert.equal(localOnlyHttp.calls.length, 0);
});

void test('accepts privacy-mode snapshots and the bridge fallback gameMode', async (): Promise<void> => {
  const http = new RecordingHttp((url: string) => {
    if (url.endsWith('/context/v1/capabilities')) {
      return stubResponse(capabilitiesPayload({
        supports: {
          snapshot: true,
          events: true,
          inventory: false,
          exposeInventory: false,
          worldAttribution: true,
          allowlistConfigured: false,
          eventBufferSize: 2048,
        },
      }));
    }
    return stubResponse(snapshotPayload({
      gameMode: 'unknown',
      heldItem: null,
      offhand: null,
      armor: [],
      inventory: { summaryOnly: true, slots: [], totalSlots: 41, usedSlots: 0, itemCount: 0 },
      vehicle: {
        type: 'minecraft:oak_boat',
        id: '00000000-0000-0000-0000-000000000001',
        name: 'Oak Boat',
      },
    }));
  });
  const adapter = createCompatContextAdapter({ http, clock: new FakeClock(0), baseUrl: BASE_URL });
  const snapshot = await adapter.getPlayerSnapshot({ name: 'Owner' });
  assert.ok(snapshot);
  assert.equal(snapshot.gameMode, 'unknown');
  assert.equal(snapshot.heldItem, null);
  assert.equal(snapshot.offhand, null);
  assert.deepEqual(snapshot.armor, []);
  assert.deepEqual(snapshot.inventory, {
    summaryOnly: true,
    slots: [],
    totalSlots: 41,
    usedSlots: 0,
    itemCount: 0,
  });
  assert.deepEqual(snapshot.vehicle, {
    type: 'minecraft:oak_boat',
    id: '00000000-0000-0000-0000-000000000001',
    name: 'Oak Boat',
  });
});

void test('events are normalized, sorted, deduplicated and malformed entries are ignored', async (): Promise<void> => {
  const valid45 = playerEvent(45, 'item_used', {
    position: { x: -100.5, y: 70.25, z: -0.5 },
    item: { id: 'minecraft:golden_apple', name: 'minecraft:golden_apple', count: 1 },
    payload: { useDuration: 32 },
  });
  const badEvent = playerEvent(45, 'block_placed', { at: 'not-a-timestamp' });
  const duplicate45 = playerEvent(45, 'block_placed', {
    block: { x: 1, y: 2, z: 3, name: 'minecraft:stone' },
  });
  const valid46 = playerEvent(46, 'block_broken', {
    block: { x: -4, y: 11, z: 7, name: 'minecraft:iron_ore' },
  });
  const valid47 = playerEvent(47, 'future_event', { payload: { custom: [1, 2, 3] } });
  const stale40 = playerEvent(40, 'player_joined');
  const invalidBlock = playerEvent(48, 'block_placed', {
    block: { x: 'oops', y: 64, z: 0, name: 'minecraft:dirt' },
  });
  const invalidPayload = playerEvent(49, 'crafted', { payload: ['not', 'an', 'object'] });
  const invalidPlayer = playerEvent(50, 'player_left', { player: { uuid: 42 } });

  const rawResponse = eventsPayload({
    events: [
      valid47,
      badEvent,
      stale40,
      invalidBlock,
      valid45,
      duplicate45,
      valid46,
      valid45,
      invalidPayload,
      invalidPlayer,
    ],
    nextSeq: 48,
    latestSeq: 47,
    earliestSeq: 45,
    hasMore: true,
    truncated: true,
  });
  const http = new RecordingHttp((url: string) => {
    if (url.endsWith('/context/v1/capabilities')) return stubResponse(capabilitiesPayload());
    return stubResponse(rawResponse);
  });
  const adapter = createCompatContextAdapter({ http, clock: new FakeClock(0), baseUrl: BASE_URL });

  const batch = await adapter.getPlayerEvents({ since: 45, limit: 10 });
  assert.deepEqual(batch.events.map((event) => event.seq), [45, 46, 47]);
  assert.deepEqual(batch.events.map((event) => event.type), ['item_used', 'block_broken', 'future_event']);
  const first = batch.events[0];
  const second = batch.events[1];
  const third = batch.events[2];
  assert.ok(first);
  assert.ok(second);
  assert.ok(third);
  assert.deepEqual(first.position, { x: -100.5, y: 70.25, z: -0.5 });
  assert.deepEqual(first.item, { id: 'minecraft:golden_apple', count: 1, name: 'minecraft:golden_apple' });
  assert.deepEqual(first.payload, { useDuration: 32 });
  assert.deepEqual(second.block, { x: -4, y: 11, z: 7, id: 'minecraft:iron_ore', dimension: 'minecraft:overworld' });
  assert.deepEqual(third.payload, { custom: [1, 2, 3] });
  assert.equal(batch.nextSeq, 48);
  assert.equal(batch.latestSeq, 47);
  assert.equal(batch.earliestSeq, 45);
  assert.equal(batch.hasMore, true);
  assert.equal(batch.truncated, true);
  assert.equal(http.calls.length, 2);
  assert.equal(http.calls[1]?.url, `${BASE_URL}/context/v1/events?since=45&limit=10`);

  const limited = await adapter.getPlayerEvents({ since: 45, limit: 1 });
  assert.deepEqual(limited.events.map((event) => event.seq), [45]);
  assert.equal(limited.nextSeq, 46);
  assert.equal(limited.hasMore, true);

  let eventCalls = 0;
  const behindHttp = new RecordingHttp((url: string) => {
    if (url.endsWith('/context/v1/capabilities')) return stubResponse(capabilitiesPayload());
    eventCalls += 1;
    return stubResponse(eventsPayload({
      events: [playerEvent(50, 'death'), playerEvent(51, 'dimension_changed')],
      nextSeq: 49,
      latestSeq: 51,
      earliestSeq: 1,
      hasMore: false,
    }));
  });
  const behind = createCompatContextAdapter({
    http: behindHttp,
    clock: new FakeClock(0),
    baseUrl: BASE_URL,
  });
  const behindBatch = await behind.getPlayerEvents({ since: 50, limit: 10 });
  assert.equal(eventCalls, 1);
  assert.deepEqual(behindBatch.events.map((event) => event.seq), [50, 51]);
  assert.equal(behindBatch.nextSeq, 52);

  const fallbackHttp = new RecordingHttp((url: string) => {
    if (url.endsWith('/context/v1/capabilities')) return stubResponse(capabilitiesPayload());
    return stubResponse(eventsPayload({
      events: [playerEvent(60, 'death')],
      nextSeq: undefined,
      latestSeq: 60,
      earliestSeq: 1,
      hasMore: false,
    }));
  });
  const fallback = createCompatContextAdapter({
    http: fallbackHttp,
    clock: new FakeClock(0),
    baseUrl: BASE_URL,
  });
  const fallbackBatch = await fallback.getPlayerEvents({ since: 60, limit: 10 });
  assert.equal(fallbackBatch.nextSeq, 61);
});

void test('malformed, unsupported and error responses degrade without throwing', async (): Promise<void> => {
  const unsupportedHttp = new RecordingHttp(() => stubResponse(capabilitiesPayload({ schemaVersion: 2 })));
  const unsupported = createCompatContextAdapter({
    http: unsupportedHttp,
    clock: new FakeClock(0),
    baseUrl: BASE_URL,
  });
  const unsupportedStatus = await unsupported.availability();
  assert.equal(unsupportedStatus.available, false);
  assert.equal(unsupportedStatus.reason, 'unsupported-version');
  assert.equal(await unsupported.getCapabilities(), null);
  assert.equal(await unsupported.getPlayerSnapshot({ name: 'Owner' }), null);
  assert.equal(unsupportedHttp.calls.length, 1);

  const protocolHttp = new RecordingHttp(() => stubResponse(capabilitiesPayload({ protocolVersion: '2' })));
  const protocolAdapter = createCompatContextAdapter({
    http: protocolHttp,
    clock: new FakeClock(0),
    baseUrl: BASE_URL,
  });
  const protocolStatus = await protocolAdapter.availability();
  assert.equal(protocolStatus.available, false);
  assert.equal(protocolStatus.reason, 'unsupported-version');
  assert.equal(protocolHttp.calls.length, 1);

  const emptyCapsHttp = new RecordingHttp(() => stubResponse(capabilitiesPayload({ capabilities: [] })));
  const emptyCaps = createCompatContextAdapter({
    http: emptyCapsHttp,
    clock: new FakeClock(0),
    baseUrl: BASE_URL,
  });
  const emptyStatus = await emptyCaps.availability();
  assert.equal(emptyStatus.available, false);
  assert.equal(emptyStatus.reason, 'no-capabilities');
  assert.deepEqual(emptyStatus.capabilities, []);
  assert.equal(emptyCapsHttp.calls.length, 1);

  const unavailableHttp = new RecordingHttp(() => stubResponse(
    { schemaVersion: 1, source: 'adapter-mod', ok: false, error: 'context_disabled' },
    { status: 503 },
  ));
  const unavailable = createCompatContextAdapter({
    http: unavailableHttp,
    clock: new FakeClock(0),
    baseUrl: BASE_URL,
  });
  const unavailableStatus = await unavailable.availability();
  assert.equal(unavailableStatus.available, false);
  assert.equal(unavailableStatus.reason, 'http-error');
  assert.equal(unavailableStatus.endpoint, BASE_URL);
  assert.equal(unavailableHttp.calls.length, 1);

  const badJsonHttp = new RecordingHttp(() => stubResponse({}, { jsonError: new SyntaxError('Unexpected token') }));
  const badJson = createCompatContextAdapter({
    http: badJsonHttp,
    clock: new FakeClock(0),
    baseUrl: BASE_URL,
  });
  const badJsonStatus = await badJson.availability();
  assert.equal(badJsonStatus.available, false);
  assert.equal(badJsonStatus.reason, 'invalid-response');

  const malformedSnapshots: readonly Record<string, unknown>[] = [
    snapshotPayload({ position: { x: 'oops', y: 64, z: 0 } }),
    snapshotPayload({ position: { x: 1, y: 64, z: Number.NaN } }),
    snapshotPayload({ position: { x: 1, y: 64, z: Number.POSITIVE_INFINITY } }),
    snapshotPayload({ health: -1 }),
    snapshotPayload({ food: 21 }),
    snapshotPayload({ xpLevel: 1.5 }),
    snapshotPayload({ gameMode: 'hardcore' }),
    snapshotPayload({ selectedHotbarSlot: 9 }),
    snapshotPayload({ timestamp: { observedAt: 'never' }, at: undefined }),
    snapshotPayload({ timestamp: { serverTime: 'bad', observedAt: OBSERVED_AT } }),
    snapshotPayload({ schemaVersion: 2 }),
    snapshotPayload({ source: 'other-mod' }),
    { ...snapshotPayload(), ok: false, error: 'player_not_found' },
    snapshotPayload({ inventory: { summaryOnly: 'yes', slots: [] } }),
    snapshotPayload({ armor: [{ slot: 'tail', id: 'minecraft:iron_sword', count: 1 }] }),
    snapshotPayload({ heldItem: { id: 42, count: 1 } }),
  ];
  for (const malformed of malformedSnapshots) {
    const http = new RecordingHttp((url: string) => {
      if (url.endsWith('/context/v1/capabilities')) return stubResponse(capabilitiesPayload());
      return stubResponse(malformed);
    });
    const adapter = createCompatContextAdapter({
      http,
      clock: new FakeClock(0),
      baseUrl: BASE_URL,
    });
    assert.equal(await adapter.getPlayerSnapshot({ name: 'Owner' }), null);
    assert.equal(http.calls.length, 2);
  }

  for (const status of [403, 404, 503]) {
    const http = new RecordingHttp((url: string) => {
      if (url.endsWith('/context/v1/capabilities')) return stubResponse(capabilitiesPayload());
      return stubResponse(
        { schemaVersion: 1, source: 'adapter-mod', ok: false, error: 'player_not_found' },
        { status },
      );
    });
    const adapter = createCompatContextAdapter({
      http,
      clock: new FakeClock(0),
      baseUrl: BASE_URL,
    });
    assert.equal(await adapter.getPlayerSnapshot({ name: 'Owner' }), null);
    assert.equal(http.calls.length, 2);
  }

  const eventFailures: readonly (() => HttpResponsePort)[] = [
    () => stubResponse(eventsPayload({ events: 'not-an-array' })),
    () => stubResponse(eventsPayload({ nextSeq: 'nan' })),
    () => stubResponse(eventsPayload({ schemaVersion: 2 })),
    () => stubResponse({ schemaVersion: 1, source: 'adapter-mod', ok: false, error: 'context_disabled' }, { status: 503 }),
    () => stubResponse({}, { jsonError: new SyntaxError('bad json') }),
    () => stubResponse({ events: [playerEvent(1, 'death')] }),
    () => stubResponse(eventsPayload({ events: [playerEvent(60, 'death')], latestSeq: 60, nextSeq: 61, truncated: 'yes' })),
  ];
  for (const failure of eventFailures) {
    const http = new RecordingHttp((url: string) => {
      if (url.endsWith('/context/v1/capabilities')) return stubResponse(capabilitiesPayload());
      return failure();
    });
    const adapter = createCompatContextAdapter({
      http,
      clock: new FakeClock(0),
      baseUrl: BASE_URL,
    });
    const batch = await adapter.getPlayerEvents({ since: 12, limit: 5 });
    assert.deepEqual(batch, {
      schemaVersion: 1,
      source: 'adapter-mod',
      events: [],
      nextSeq: 12,
      hasMore: false,
    });
    assert.equal(http.calls.length, 2);
    assert.equal(http.calls[1]?.url, `${BASE_URL}/context/v1/events?since=12&limit=5`);
  }

  const invalidLimitHttp = new RecordingHttp((url: string) => {
    if (url.endsWith('/context/v1/capabilities')) return stubResponse(capabilitiesPayload());
    return stubResponse(eventsPayload());
  });
  const invalidLimit = createCompatContextAdapter({
    http: invalidLimitHttp,
    clock: new FakeClock(0),
    baseUrl: BASE_URL,
  });
  const invalidLimitBatch = await invalidLimit.getPlayerEvents({ since: 1, limit: 0 });
  assert.equal(invalidLimitBatch.nextSeq, 44);
  assert.equal(invalidLimitHttp.calls[1]?.url, `${BASE_URL}/context/v1/events?since=1&limit=100`);
});

void test('base URL resolution prefers explicit baseUrl, then discovery, then environment fallbacks', async (): Promise<void> => {
  let discoverCalls = 0;
  const explicitHttp = new RecordingHttp(() => stubResponse(capabilitiesPayload()));
  const explicit = createCompatContextAdapter({
    http: explicitHttp,
    clock: new FakeClock(0),
    baseUrl: 'http://explicit.test:21001',
    discover: (): Promise<string | null> => {
      discoverCalls += 1;
      return Promise.resolve('http://discovered.test:21002');
    },
    env: new FakeEnv({ MC_AGENT_ADAPTER_CONTEXT_URL: 'http://env.test:21003' }),
  });
  const explicitStatus = await explicit.availability();
  assert.equal(explicitStatus.available, true);
  assert.equal(explicitStatus.endpoint, 'http://explicit.test:21001');
  assert.equal(explicitHttp.calls[0]?.url, 'http://explicit.test:21001/context/v1/capabilities');
  assert.equal(discoverCalls, 0);

  let discoveredCalls = 0;
  const discoveredHttp = new RecordingHttp(() => stubResponse(capabilitiesPayload()));
  const discovered = createCompatContextAdapter({
    http: discoveredHttp,
    clock: new FakeClock(0),
    discover: (): Promise<string | null> => {
      discoveredCalls += 1;
      return Promise.resolve('http://discovered.test:21002/lua/');
    },
    env: new FakeEnv({ MC_AGENT_ADAPTER_CONTEXT_URL: 'http://env.test:21003' }),
  });
  const discoveredStatus = await discovered.availability();
  assert.equal(discoveredStatus.available, true);
  assert.equal(discoveredStatus.endpoint, 'http://discovered.test:21002');
  assert.equal(discoveredHttp.calls[0]?.url, 'http://discovered.test:21002/context/v1/capabilities');
  assert.equal((await discovered.availability()).endpoint, 'http://discovered.test:21002');
  assert.equal(discoveredCalls, 1);
  assert.equal(discoveredHttp.calls.length, 1);

  const envHttp = new RecordingHttp(() => stubResponse(capabilitiesPayload()));
  const envAdapter = createCompatContextAdapter({
    http: envHttp,
    clock: new FakeClock(0),
    discover: (): Promise<string | null> => Promise.resolve(null),
    env: new FakeEnv({
      MC_AGENT_ADAPTER_CONTEXT_URL: 'http://env.test:21003/',
      MC_AGENT_LUA_URL: 'http://legacy.test:21004/lua',
    }),
  });
  const envStatus = await envAdapter.availability();
  assert.equal(envStatus.endpoint, 'http://env.test:21003');
  assert.equal(envHttp.calls[0]?.url, 'http://env.test:21003/context/v1/capabilities');

  const legacyUrlHttp = new RecordingHttp(() => stubResponse(capabilitiesPayload()));
  const legacyUrl = createCompatContextAdapter({
    http: legacyUrlHttp,
    clock: new FakeClock(0),
    env: new FakeEnv({ MC_AGENT_LUA_URL: 'http://legacy.test:21004/lua' }),
  });
  assert.equal((await legacyUrl.availability()).endpoint, 'http://legacy.test:21004');
  assert.equal(legacyUrlHttp.calls[0]?.url, 'http://legacy.test:21004/context/v1/capabilities');

  const legacyPortHttp = new RecordingHttp(() => stubResponse(capabilitiesPayload()));
  const legacyPort = createCompatContextAdapter({
    http: legacyPortHttp,
    clock: new FakeClock(0),
    env: new FakeEnv({ MC_AGENT_LUA_PORT: '25595' }),
  });
  assert.equal((await legacyPort.availability()).endpoint, 'http://127.0.0.1:25595');
  assert.equal(legacyPortHttp.calls[0]?.url, 'http://127.0.0.1:25595/context/v1/capabilities');

  const discoverThrowsHttp = new RecordingHttp(() => stubResponse(capabilitiesPayload()));
  const { logger, debugMessages } = createTestLogger();
  const discoverThrows = createCompatContextAdapter({
    http: discoverThrowsHttp,
    clock: new FakeClock(0),
    logger,
    discover: (): Promise<string | null> => Promise.reject(new Error('SLP marker missing')),
    env: new FakeEnv({ MC_AGENT_LUA_PORT: '25596' }),
  });
  const throwsStatus = await discoverThrows.availability();
  assert.equal(throwsStatus.available, true);
  assert.equal(throwsStatus.endpoint, 'http://127.0.0.1:25596');
  assert.ok(debugMessages.some((message) => message.includes('discovery failed')));

  const discoverFailsNoEnvHttp = new RecordingHttp(() => {
    throw new Error('HTTP must not be called');
  });
  const discoverFailsNoEnv = createCompatContextAdapter({
    http: discoverFailsNoEnvHttp,
    clock: new FakeClock(0),
    discover: (): Promise<string | null> => Promise.reject(new Error('discovery unavailable')),
  });
  const noEnvStatus = await discoverFailsNoEnv.availability();
  assert.equal(noEnvStatus.available, false);
  assert.equal(noEnvStatus.reason, 'discovery-failed');
  assert.equal(discoverFailsNoEnvHttp.calls.length, 0);

  let invalidDiscoverCalls = 0;
  const invalidExplicit = createCompatContextAdapter({
    http: new RecordingHttp(() => {
      throw new Error('HTTP must not be called');
    }),
    clock: new FakeClock(0),
    baseUrl: 'ftp://explicit.test:21001',
    discover: (): Promise<string | null> => {
      invalidDiscoverCalls += 1;
      return Promise.resolve('http://discovered.test:21002');
    },
    env: new FakeEnv({ MC_AGENT_ADAPTER_CONTEXT_URL: 'http://env.test:21003' }),
  });
  const invalidExplicitStatus = await invalidExplicit.availability();
  assert.equal(invalidExplicitStatus.available, false);
  assert.equal(invalidExplicitStatus.reason, 'invalid-endpoint');
  assert.equal(invalidDiscoverCalls, 0);

  const invalidDiscoverHttp = new RecordingHttp(() => {
    throw new Error('HTTP must not be called');
  });
  const invalidDiscover = createCompatContextAdapter({
    http: invalidDiscoverHttp,
    clock: new FakeClock(0),
    discover: (): Promise<string | null> => Promise.resolve('not a url'),
    env: new FakeEnv({ MC_AGENT_ADAPTER_CONTEXT_URL: 'http://env.test:21003' }),
  });
  const invalidDiscoverStatus = await invalidDiscover.availability();
  assert.equal(invalidDiscoverStatus.available, false);
  assert.equal(invalidDiscoverStatus.reason, 'invalid-endpoint');
  assert.equal(invalidDiscoverHttp.calls.length, 0);

  const invalidEnvHttp = new RecordingHttp(() => {
    throw new Error('HTTP must not be called');
  });
  const invalidEnv = createCompatContextAdapter({
    http: invalidEnvHttp,
    clock: new FakeClock(0),
    env: new FakeEnv({ MC_AGENT_ADAPTER_CONTEXT_URL: 'http://user:secret@bad.test:1' }),
  });
  const invalidEnvStatus = await invalidEnv.availability();
  assert.equal(invalidEnvStatus.available, false);
  assert.equal(invalidEnvStatus.reason, 'invalid-endpoint');
  assert.equal(invalidEnvHttp.calls.length, 0);
});

void test('capabilities are cached per TTL and concurrent probes share one HTTP request', async (): Promise<void> => {
  const clock = new FakeClock(10_000);
  let capabilityRequests = 0;
  const http = new RecordingHttp((url: string) => {
    if (url.endsWith('/context/v1/capabilities')) {
      capabilityRequests += 1;
      return stubResponse(capabilitiesPayload({
        modVersion: `0.5.${capabilityRequests}`,
        eventEpoch: `epoch-${capabilityRequests}`,
      }));
    }
    return stubResponse(snapshotPayload());
  });
  const adapter = createCompatContextAdapter({
    http,
    clock,
    baseUrl: BASE_URL,
    cacheTtlMs: 5_000,
  });

  const [status, capabilities, pong] = await Promise.all([
    adapter.availability(),
    adapter.getCapabilities(),
    adapter.ping?.() ?? Promise.resolve(false),
  ]);
  assert.equal(status.available, true);
  assert.ok(capabilities);
  assert.equal(capabilities.modVersion, '0.5.1');
  assert.equal(capabilities.eventEpoch, 'epoch-1');
  assert.equal(pong, true);
  assert.equal(capabilityRequests, 1);
  assert.equal(http.calls.length, 1);

  clock.advance(4_999);
  const cached = await adapter.getCapabilities();
  assert.ok(cached);
  assert.equal(cached.eventEpoch, 'epoch-1');
  assert.equal(capabilityRequests, 1);

  clock.advance(1);
  const refreshed = await adapter.getCapabilities();
  assert.ok(refreshed);
  assert.equal(refreshed.eventEpoch, 'epoch-2');
  assert.equal(refreshed.modVersion, '0.5.2');
  assert.equal(capabilityRequests, 2);
  assert.equal(http.calls.length, 2);
});

void test('events cursor resets to firstSeq when the server epoch changes and retries once', async (): Promise<void> => {
  let capabilitiesCalls = 0;
  let eventCalls = 0;
  const http = new RecordingHttp((url: string) => {
    if (url.endsWith('/context/v1/capabilities')) {
      capabilitiesCalls += 1;
      return stubResponse(capabilitiesPayload({
        eventEpoch: capabilitiesCalls === 1 ? 'epoch-1' : 'epoch-2',
        eventCursor: { firstSeq: 1, latestSeq: capabilitiesCalls === 1 ? 50 : 5, maxLimit: 500 },
      }));
    }
    if (url.includes('/context/v1/events')) {
      eventCalls += 1;
      if (eventCalls === 1) {
        return stubResponse(eventsPayload({
          epoch: 'epoch-2',
          events: [],
          nextSeq: 48,
          latestSeq: 5,
          earliestSeq: 1,
          hasMore: false,
          truncated: false,
        }));
      }
      return stubResponse(eventsPayload({
        epoch: 'epoch-2',
        events: [playerEvent(1, 'player_joined'), playerEvent(2, 'block_placed')],
        nextSeq: 3,
        latestSeq: 5,
        earliestSeq: 1,
        hasMore: true,
        truncated: false,
      }));
    }
    return stubResponse({ unexpected: url }, { status: 404 });
  });
  const adapter = createCompatContextAdapter({ http, clock: new FakeClock(0), baseUrl: BASE_URL });

  const batch = await adapter.getPlayerEvents({ since: 48, limit: 100 });
  assert.equal(capabilitiesCalls, 2);
  assert.equal(eventCalls, 2);
  assert.equal(batch.epoch, 'epoch-2');
  assert.deepEqual(batch.events.map((event) => event.seq), [1, 2]);
  assert.equal(batch.nextSeq, 3);
  assert.equal(batch.hasMore, true);
  assert.equal(http.calls.length, 4);
  assert.equal(http.calls[0]?.url, `${BASE_URL}/context/v1/capabilities`);
  assert.equal(http.calls[1]?.url, `${BASE_URL}/context/v1/events?since=48&limit=100`);
  assert.equal(http.calls[2]?.url, `${BASE_URL}/context/v1/capabilities`);
  assert.equal(http.calls[3]?.url, `${BASE_URL}/context/v1/events?since=1&limit=100`);
  assert.equal((await adapter.getCapabilities())?.eventEpoch, 'epoch-2');
  assert.equal(capabilitiesCalls, 2);
});

void test('an events cursor ahead of the server latestSeq recovers without re-probing capabilities', async (): Promise<void> => {
  let eventCalls = 0;
  const http = new RecordingHttp((url: string) => {
    if (url.endsWith('/context/v1/capabilities')) {
      return stubResponse(capabilitiesPayload({
        eventCursor: { firstSeq: 1, latestSeq: 5, maxLimit: 500 },
      }));
    }
    if (url.includes('/context/v1/events')) {
      eventCalls += 1;
      if (eventCalls === 1) {
        return stubResponse(eventsPayload({
          events: [],
          nextSeq: 99,
          latestSeq: 5,
          earliestSeq: 1,
          hasMore: false,
          truncated: false,
        }));
      }
      return stubResponse(eventsPayload({
        events: [playerEvent(1, 'player_joined')],
        nextSeq: 2,
        latestSeq: 5,
        earliestSeq: 1,
        hasMore: false,
        truncated: false,
      }));
    }
    return stubResponse({ unexpected: url }, { status: 404 });
  });
  const adapter = createCompatContextAdapter({ http, clock: new FakeClock(0), baseUrl: BASE_URL });

  const batch = await adapter.getPlayerEvents({ since: 99 });
  assert.deepEqual(batch.events.map((event) => event.seq), [1]);
  assert.equal(batch.nextSeq, 2);
  assert.equal(eventCalls, 2);
  assert.equal(http.calls.length, 3);
  assert.equal(http.calls[0]?.url, `${BASE_URL}/context/v1/capabilities`);
  assert.equal(http.calls[1]?.url, `${BASE_URL}/context/v1/events?since=99&limit=100`);
  assert.equal(http.calls[2]?.url, `${BASE_URL}/context/v1/events?since=1&limit=100`);
});
