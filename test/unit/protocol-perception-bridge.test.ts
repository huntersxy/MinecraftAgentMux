import test from 'node:test';
import assert from 'node:assert/strict';

import type { ClockPort, LoggerPort, SessionIdentity } from '../../src/ports/index.ts';
import {
  WorldModel,
  createContextBroker,
  type BlockSample,
  type ThreatSignal,
} from '../../src/modules/perception/index.ts';
import {
  createProtocolContextProvider,
  createProtocolContextProviders,
  createProtocolPerceptionBridge,
  planProtocolBlockSamplePositions,
  type ProtocolPerceptionAdapterLike,
  type ProtocolPerceptionScheduler,
} from '../../src/runtime/backends/index.ts';
import { createSessionRuntime, type SessionCoreDeps } from '../../src/app/session-runtime.ts';
import { nodePlatform } from '../../src/runtime/platform/node.ts';

/* -------------------------------------------------------------------------- */
/* Test doubles                                                               */
/* -------------------------------------------------------------------------- */

const NOW_MS = Date.UTC(2026, 0, 2, 12, 0, 0);
const IDENTITY: SessionIdentity = {
  serverKey: 'protocol-test-server',
  host: '127.0.0.1',
  port: 25565,
  dimension: 'overworld',
  worldId: 'Protocol Test',
};

class FakeClock implements ClockPort {
  now = NOW_MS;

  nowMs(): number {
    return this.now;
  }

  nowIso(): string {
    return new Date(this.now).toISOString();
  }

  advance(ms: number): void {
    this.now += ms;
  }
}

interface ManualTimer {
  readonly intervalMs: number;
  readonly callback: () => void;
  cancelled: boolean;
}

interface ManualSchedulerHandle {
  readonly scheduler: ProtocolPerceptionScheduler;
  readonly timers: ManualTimer[];
  readonly cancelCount: () => number;
}

function createManualScheduler(): ManualSchedulerHandle {
  const timers: ManualTimer[] = [];
  let cancels = 0;
  return {
    timers,
    cancelCount: () => cancels,
    scheduler: {
      every(intervalMs: number, callback: () => void): () => void {
        const timer: ManualTimer = { intervalMs, callback, cancelled: false };
        timers.push(timer);
        return (): void => {
          if (!timer.cancelled) cancels += 1;
          timer.cancelled = true;
        };
      },
    },
  };
}

interface TestLogger extends LoggerPort {
  readonly entries: { readonly level: string; readonly message: string }[];
}

function createTestLogger(): TestLogger {
  const entries: { readonly level: string; readonly message: string }[] = [];
  return {
    entries,
    debug(message: string): void {
      entries.push({ level: 'debug', message });
    },
    info(message: string): void {
      entries.push({ level: 'info', message });
    },
    warn(message: string): void {
      entries.push({ level: 'warn', message });
    },
    error(message: string): void {
      entries.push({ level: 'error', message });
    },
  };
}

function stateValue(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    position: { x: 0.5, y: 64, z: 0.5 },
    dimension: 'overworld',
    inWorld: true,
    health: 20,
    food: 20,
    oxygen: 300,
    onGround: true,
    inWater: false,
    inLava: false,
    dead: false,
    flying: false,
    gameMode: 'survival',
    yawDeg: 0,
    pitchDeg: 0,
    raw: {},
    ...overrides,
  };
}

function addTree(samples: BlockSample[], cx: number, baseY: number, cz: number): void {
  for (let dy = 0; dy < 3; dy += 1) {
    samples.push({ position: { x: cx, y: baseY + dy, z: cz }, name: 'oak_log' });
  }
  for (let dx = -1; dx <= 1; dx += 1) {
    for (let dz = -1; dz <= 1; dz += 1) {
      if (dx === 0 && dz === 0) {
        samples.push({ position: { x: cx, y: baseY + 3, z: cz }, name: 'oak_leaves' });
        continue;
      }
      samples.push({ position: { x: cx + dx, y: baseY + 2, z: cz + dz }, name: 'oak_leaves' });
      samples.push({ position: { x: cx + dx, y: baseY + 3, z: cz + dz }, name: 'oak_leaves' });
    }
  }
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

/* -------------------------------------------------------------------------- */
/* Bridge unit tests                                                          */
/* -------------------------------------------------------------------------- */

void test('state tick applies a protocol-self WorldSignal; snapshot feeds a protocol.self ContextItem', async () => {
  const clock = new FakeClock();
  const world = new WorldModel({ clock });
  const seenSnapshots: string[] = [];
  let stateCalls = 0;
  const adapter: ProtocolPerceptionAdapterLike = {
    world: {
      observeState: (): unknown => {
        stateCalls += 1;
        return { available: true, observedAt: clock.nowMs(), state: stateValue() };
      },
    },
  };
  const bridge = createProtocolPerceptionBridge({
    adapter,
    world,
    clock,
    identity: IDENTITY,
    scope: IDENTITY,
    includeEntities: false,
    onSnapshot: (snapshot): void => {
      seenSnapshots.push(snapshot.summary);
    },
  });

  assert.equal(world.signals(clock.nowMs()).length, 0);
  const result = await bridge.tickState();
  assert.equal(result.status, 'ok');
  assert.equal(result.ok, true);
  assert.equal(result.applied, true);
  assert.equal(stateCalls, 1);
  assert.equal(bridge.stats.stateSignalsApplied, 1);
  assert.equal(bridge.stats.stateTicks, 1);

  const signals = world.signals(clock.nowMs());
  assert.equal(signals.length, 1);
  const signal = signals[0];
  assert.ok(signal);
  assert.equal(signal.source, 'protocol-self');
  assert.equal(signal.kind, 'player-state');
  assert.equal(signal.confidence, 1);
  assert.deepEqual(signal.scope, IDENTITY);
  const payload = signal.payload as Record<string, unknown>;
  assert.deepEqual(payload['position'], { x: 0.5, y: 64, z: 0.5 });
  assert.equal(payload['health'], 20);

  const snapshot = bridge.latestSnapshot();
  assert.ok(snapshot);
  assert.ok(snapshot.summary.startsWith('self '));
  assert.ok(snapshot.summary.includes('health 20'));
  assert.equal(snapshot.expiresAt, NOW_MS + 5000);
  assert.equal(seenSnapshots.length, 1);

  const provider = createProtocolContextProvider(bridge);
  assert.equal(provider.id, 'protocol.self');
  assert.equal(createProtocolContextProviders(bridge).length, 1);
  const broker = createContextBroker({ clock, world, providers: [provider] });
  assert.ok(broker.providerIds().includes('protocol.self'));
  const packet = await broker.build({ audience: 'chat' });
  const selfItem = packet.items.find((item) => item.kind === 'self');
  assert.ok(selfItem);
  assert.equal(selfItem.provenance.source, 'protocol-self');
  assert.equal(selfItem.provenance.observedAt, NOW_MS);
  assert.equal(selfItem.provenance.confidence, 1);

  // The provider disappears once the snapshot expires.
  clock.advance(6000);
  assert.equal(bridge.latestSnapshot(), null);
  const expired = await broker.build({ audience: 'chat' });
  assert.equal(expired.items.some((item) => item.kind === 'self'), false);
});

void test('block tick samples a bounded radius/vertical strip and ingests LOD tree features', async () => {
  const clock = new FakeClock();
  const world = new WorldModel({ clock });
  const samples: BlockSample[] = [];
  addTree(samples, 2, 64, 2);
  const queries: { positions?: readonly unknown[] }[] = [];
  const adapter: ProtocolPerceptionAdapterLike = {
    world: {
      observeState: (): unknown => ({ available: true, observedAt: clock.nowMs(), state: stateValue() }),
      readBlockSamples: (query): unknown => {
        queries.push(query);
        return { available: true, sampledAt: clock.nowMs(), samples, skipped: 0 };
      },
    },
  };
  const bridge = createProtocolPerceptionBridge({
    adapter,
    world,
    clock,
    identity: IDENTITY,
    blockRadius: 4,
    maxBlockSamples: 200,
    includeEntities: false,
  });

  assert.equal(world.query('feature').features.length, 0);
  await bridge.tickState();
  const result = await bridge.tickBlocks();
  assert.equal(result.status, 'ok');
  assert.equal(result.ingested, true);
  assert.equal(result.samples, samples.length);
  assert.equal(result.requested, 200);
  assert.equal(bridge.stats.blockSamplesIngested, samples.length);

  const query = queries[0];
  assert.ok(query);
  const positions = query.positions ?? [];
  assert.equal(positions.length, 200);
  assert.ok(positions.some((position) => {
    const point = position as { x?: number; y?: number; z?: number };
    return point.x === 2 && point.y === 64 && point.z === 2;
  }));
  assert.ok(positions.every((position) => {
    const point = position as { x?: number; y?: number; z?: number };
    if (point.x === undefined || point.z === undefined || point.y === undefined) return false;
    return Math.abs(point.x) <= 4 && Math.abs(point.z) <= 4 && Math.abs(point.y - 64) <= 4;
  }));

  const features = world.query('feature').features;
  assert.ok(features.some((feature) => feature.kind === 'tree' || feature.kind === 'forest'));
});

void test('hostile entities become protocol-observed ThreatSignals and invoke onThreat only for new threats', async () => {
  const clock = new FakeClock();
  const world = new WorldModel({ clock });
  const seen: ThreatSignal[] = [];
  const entities = [
    { id: 9, name: 'zombie', type: 'hostile', position: { x: 3, y: 64, z: 0 }, distance: 3 },
    { id: 10, name: 'cow', type: 'animal', position: { x: 2, y: 64, z: 0 }, distance: 2 },
    { id: 11, name: 'skeleton', type: 'hostile', position: { x: 40, y: 64, z: 0 }, distance: 40 },
  ];
  const adapter: ProtocolPerceptionAdapterLike = {
    world: {
      observeState: (): unknown => ({ available: true, observedAt: clock.nowMs(), state: stateValue() }),
    },
    backend: {
      observe: (): unknown => ({ nearbyEntities: { entities: entities.map((entity) => ({ ...entity })) } }),
    },
  };
  const bridge = createProtocolPerceptionBridge({
    adapter,
    world,
    clock,
    identity: IDENTITY,
    hostileRange: 12,
    threatTtlMs: 15_000,
    onThreat: (threat): void => {
      seen.push(threat);
    },
  });

  const first = await bridge.tickState();
  assert.equal(first.status, 'ok');
  assert.equal(first.threats, 1);

  const threats = world.threats(clock.nowMs());
  assert.equal(threats.length, 1);
  const threat = threats[0];
  assert.ok(threat);
  assert.equal(threat.kind, 'hostile-entity');
  assert.equal(threat.priority, 'high');
  assert.equal(threat.source, 'protocol-observed');
  assert.equal(threat.relativeTo, 'self');
  assert.equal(threat.target.name, 'zombie');
  assert.equal(threat.target.category, 'hostile');
  assert.deepEqual(threat.position, { x: 3, y: 64, z: 0 });
  assert.equal(threat.expiresAt, NOW_MS + 15_000);
  assert.equal(seen.length, 1);
  assert.equal(bridge.stats.threatCallbacks, 1);
  assert.equal(bridge.threats(clock.nowMs()).length, 1);

  // A repeat observation refreshes the same threat without re-firing onThreat.
  await bridge.tickState();
  assert.equal(seen.length, 1);
  assert.equal(world.threats(clock.nowMs()).length, 1);

  clock.advance(15_001);
  assert.equal(world.threats(clock.nowMs()).length, 0);
});

void test('tick errors are isolated, unavailable adapters do not throw, and concurrent ticks are skipped', async () => {
  const clock = new FakeClock();
  const world = new WorldModel({ clock });
  const logger = createTestLogger();

  const empty = createProtocolPerceptionBridge({
    adapter: {},
    world,
    clock,
    identity: IDENTITY,
  });
  const unavailable = await empty.tickState();
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.ok, false);
  assert.equal((await empty.tickBlocks()).status, 'unavailable');
  const combined = await empty.tick();
  assert.equal(combined.ok, false);

  const throwing = createProtocolPerceptionBridge({
    adapter: { world: { observeState: (): unknown => { throw new Error('boom'); } } },
    world,
    clock,
    identity: IDENTITY,
    includeEntities: false,
    logger,
  });
  const failed = await throwing.tickState();
  assert.equal(failed.status, 'error');
  assert.ok(failed.error?.includes('boom'));
  assert.ok(throwing.stats.errors >= 1);
  assert.ok(logger.entries.some((entry) => entry.level === 'warn'));

  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = createProtocolPerceptionBridge({
    adapter: {
      world: {
        observeState: async (): Promise<unknown> => {
          await gate;
          return { available: true, observedAt: clock.nowMs(), state: stateValue() };
        },
      },
    },
    world,
    clock,
    identity: IDENTITY,
    includeEntities: false,
  });
  const first = slow.tickState();
  const overlap = await slow.tickState();
  assert.equal(overlap.status, 'skipped');
  assert.equal(overlap.reason, 'in-flight');
  if (release !== undefined) release();
  const settled = await first;
  assert.equal(settled.status, 'ok');
});

void test('start/stop/dispose are idempotent, schedule state and block intervals, and cancel them', async () => {
  const clock = new FakeClock();
  const world = new WorldModel({ clock });
  const scheduler = createManualScheduler();
  let observeCalls = 0;
  const adapter: ProtocolPerceptionAdapterLike = {
    world: {
      observeState: (): unknown => {
        observeCalls += 1;
        return { available: true, observedAt: clock.nowMs(), state: stateValue() };
      },
    },
  };
  const bridge = createProtocolPerceptionBridge({
    adapter,
    world,
    clock,
    identity: IDENTITY,
    scheduler: scheduler.scheduler,
    stateIntervalMs: 111,
    sampleIntervalMs: 222,
    includeEntities: false,
  });

  assert.equal(bridge.isRunning(), false);
  assert.equal(bridge.start(), true);
  assert.equal(bridge.start(), true);
  assert.deepEqual(scheduler.timers.map((timer) => timer.intervalMs), [111, 222]);
  assert.equal(bridge.isRunning(), true);

  await flushAsync();
  assert.equal(observeCalls, 1, 'start() performs one immediate tick');
  assert.equal(bridge.stats.stateTicks, 1);

  const timer = scheduler.timers[0];
  assert.ok(timer);
  timer.callback();
  await flushAsync();
  assert.equal(observeCalls, 2);

  assert.equal(bridge.stop(), true);
  assert.equal(bridge.stop(), false);
  assert.equal(bridge.isRunning(), false);
  assert.ok(scheduler.timers.every((entry) => entry.cancelled));
  assert.equal(scheduler.cancelCount(), 2);

  assert.equal(bridge.start(), true);
  assert.equal(scheduler.timers.length, 4);
  assert.equal(bridge.stop(), true);

  bridge.dispose();
  bridge.dispose();
  assert.equal(bridge.isDisposed(), true);
  assert.equal(bridge.start(), false);
  assert.equal(bridge.isRunning(), false);
});

void test('block sample plan stays inside the radius/vertical budget and truncates to maxBlockSamples', () => {
  const positions = planProtocolBlockSamplePositions(
    { x: 0.5, y: 64, z: 0.5 },
    { radius: 6, verticalBelow: 4, verticalAbove: 4, maxSamples: 50 },
  );
  assert.equal(positions.length, 50);
  assert.ok(positions.every((position) => (
    Math.abs(position.x) <= 6
    && Math.abs(position.z) <= 6
    && position.y >= 60
    && position.y <= 68
  )));
});

/* -------------------------------------------------------------------------- */
/* SessionRuntime integration                                                 */
/* -------------------------------------------------------------------------- */

class IntegrationRawBackend {
  state(): unknown {
    return stateValue();
  }

  blocksAt(args: Record<string, unknown>): unknown {
    const positions = Array.isArray(args['positions']) ? args['positions'] : [];
    const blocks: unknown[] = [];
    for (const value of positions) {
      if (typeof value !== 'object' || value === null) continue;
      const row = value as Record<string, unknown>;
      const x = typeof row['x'] === 'number' ? row['x'] : 0;
      const y = typeof row['y'] === 'number' ? row['y'] : 0;
      const z = typeof row['z'] === 'number' ? row['z'] : 0;
      blocks.push({ x, y, z, name: this.blockNameAt(x, y, z) });
    }
    return { ok: true, blocks };
  }

  private blockNameAt(x: number, y: number, z: number): string {
    if (x === 2 && z === 2 && y >= 64 && y <= 66) return 'oak_log';
    const dx = x - 2;
    const dz = z - 2;
    if (dx >= -1 && dx <= 1 && dz >= -1 && dz <= 1) {
      if (dx === 0 && dz === 0 && y === 67) return 'oak_leaves';
      if ((dx !== 0 || dz !== 0) && (y === 66 || y === 67)) return 'oak_leaves';
    }
    return y === 63 ? 'stone' : 'air';
  }

  observe(): unknown {
    return {
      nearbyEntities: {
        entities: [
          { id: 'z1', name: 'zombie', position: { x: 1, y: 64, z: 0 }, distance: 1 },
        ],
      },
    };
  }

  stop(): unknown {
    return { ok: true };
  }
}

function createCore(clock: FakeClock): SessionCoreDeps {
  return { platform: { ...nodePlatform, clock } };
}

void test('createSessionRuntime wires protocol perception by default for a backend and exposes manual refresh', async () => {
  const clock = new FakeClock();
  const scheduler = createManualScheduler();
  const runtime = await createSessionRuntime({
    core: createCore(clock),
    identity: IDENTITY,
    backend: new IntegrationRawBackend(),
    protocolPerception: {
      scheduler: scheduler.scheduler,
      stateIntervalMs: 1000,
      sampleIntervalMs: 5000,
      blockRadius: 4,
      maxBlockSamples: 400,
    },
  });
  try {
    assert.ok(runtime.protocolPerceptionBridge);
    assert.equal(runtime.services.protocolPerception, runtime.protocolPerceptionBridge);
    assert.equal(runtime.protocolPerceptionBridge.isRunning(), false);
    assert.ok(runtime.contextBroker.providerIds().includes('protocol.self'));

    const tick = await runtime.refreshPerception();
    assert.ok(tick);
    assert.equal(tick.state.status, 'ok');
    assert.ok(tick.blocks.status === 'ok');
    assert.ok(runtime.worldModel.signals(clock.nowMs()).some((signal) => signal.source === 'protocol-self'));
    assert.ok(runtime.worldModel.threats(clock.nowMs()).some((threat) => threat.kind === 'hostile-entity'));
    assert.ok(runtime.worldModel.query('feature').features.some((feature) => feature.kind === 'tree'));

    const packet = await runtime.contextBroker.build({ audience: 'chat' });
    assert.ok(packet.items.some((item) => item.kind === 'self' && item.provenance.source === 'protocol-self'));

    const started = runtime.start();
    assert.equal(started, false); // passive runtime has no scheduler; protocol bridge still starts
    assert.equal(runtime.protocolPerceptionBridge.isRunning(), true);
    assert.deepEqual(scheduler.timers.map((timer) => timer.intervalMs), [1000, 5000]);
    await runtime.stop();
    assert.equal(runtime.protocolPerceptionBridge.isRunning(), false);
    assert.ok(scheduler.timers.every((timer) => timer.cancelled));
  } finally {
    await runtime.dispose();
    assert.equal(runtime.protocolPerceptionBridge.isDisposed(), true);
  }
});

void test('createSessionRuntime creates no protocol bridge without a backend or when disabled', async () => {
  const clock = new FakeClock();
  const runtime = await createSessionRuntime({ core: createCore(clock), identity: IDENTITY });
  try {
    assert.equal(runtime.protocolPerceptionBridge, null);
    assert.equal(runtime.services.protocolPerception, null);
    assert.equal(await runtime.refreshPerception(), null);
  } finally {
    await runtime.dispose();
  }

  const disabled = await createSessionRuntime({
    core: createCore(clock),
    identity: IDENTITY,
    backend: new IntegrationRawBackend(),
    protocolPerception: false,
  });
  try {
    assert.equal(disabled.protocolPerceptionBridge, null);
  } finally {
    await disabled.dispose();
  }
});
