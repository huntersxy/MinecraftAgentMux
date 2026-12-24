import test from 'node:test';
import assert from 'node:assert/strict';

import { createReflexRuntimeServices } from '../../src/runtime/backends/index.ts';
import type { ReflexRuntimeTimerScheduler } from '../../src/runtime/backends/index.ts';
import type { ClockPort } from '../../src/ports/platform.ts';
import type { ReflexEatRequest, ReflexEatResult, ReflexDecision } from '../../src/modules/reflex/index.ts';
import type { ThreatSignal } from '../../src/modules/perception/index.ts';

const baseClock: ClockPort = { nowMs: (): number => Date.parse('2026-01-01T00:00:00.000Z'), nowIso: (): string => '2026-01-01T00:00:00.000Z' };

function createManualScheduler(): ReflexRuntimeTimerScheduler & { readonly intervals: { readonly intervalMs: number; readonly callback: () => void; cancelled: boolean }[] } {
  const intervals: { readonly intervalMs: number; readonly callback: () => void; cancelled: boolean }[] = [];
  return {
    intervals,
    every: (intervalMs: number, callback: () => void): (() => void) => {
      const entry = { intervalMs, callback, cancelled: false };
      intervals.push(entry);
      return (): void => { entry.cancelled = true; };
    },
    setTimeout: (): (() => void) => (): void => undefined,
  };
}

function hungryBackend(): Record<string, unknown> {
  return {
    state: (): Record<string, unknown> => ({
      inWorld: true, dead: false, username: 'Bot', position: { x: 0, y: 64, z: 0 },
      blockPosition: { x: 0, y: 64, z: 0 }, health: 16, food: 10, oxygen: 20, onGround: true,
      time: { timeOfDay: 6000 }, game: { dimension: 'overworld', gameMode: 'survival' },
    }),
    inventory: (): Record<string, unknown> => ({
      items: [{ name: 'bread', count: 2, slot: 0 }], counts: { bread: 2 },
    }),
    observe: (): Record<string, unknown> => ({
      nearbyEntities: { entities: [] },
    }),
  };
}

void test('reflex runtime auto-eats hungry state through injected action port and cleans up lifecycle', async () => {
  const eaten: ReflexEatRequest[] = [];
  const scheduler = createManualScheduler();
  const runtime = createReflexRuntimeServices({
    backend: hungryBackend(),
    clock: baseClock,
    scheduler,
    actions: {
      eat: (request: ReflexEatRequest): ReflexEatResult => {
        eaten.push(request);
        return { ok: true, item: request.item, foodAfter: 14 };
      },
      respawn: () => Promise.resolve({ ok: true }),
    },
    policy: { mode: 'survival', preset: null, radius: 8, target: null, threatDebounceMs: 0, threatMaxAgeMs: 1000, threatMinPriority: 'low', threatMinConfidence: 0 },
  });
  assert.equal(runtime.start(), true);
  assert.equal(runtime.isRunning(), true);
  assert.equal(scheduler.intervals.length, 1);
  assert.equal(scheduler.intervals[0]?.intervalMs, 1000);

  const decision: ReflexDecision = await runtime.runCycleNow();
  assert.equal(decision.action, 'eat');
  assert.equal(eaten.length, 1);
  const firstEat = eaten[0];
  assert.ok(firstEat);
  assert.equal(firstEat.item, 'bread');
  assert.ok(runtime.snapshot().cycles >= 1);

  assert.equal(runtime.start(), true);
  assert.equal(scheduler.intervals.length, 1);
  assert.equal(runtime.stop(), true);
  const firstInterval = scheduler.intervals[0];
  assert.ok(firstInterval);
  assert.equal(firstInterval.intervalMs, 1000);
  runtime.dispose();
  runtime.dispose();
  assert.equal(runtime.isDisposed(), true);
});

void test('reflex runtime subscribes and unsubscribes from the protocol threat source', async () => {
  const box: { listener: ((signal: ThreatSignal) => void) | null } = { listener: null };
  let unsubscribed = 0;
  const threatSource = {
    subscribeThreats: (listener: (signal: ThreatSignal) => void): (() => void) => {
      box.listener = listener;
      return (): void => { unsubscribed += 1; };
    },
  };
  const scheduler = createManualScheduler();
  const runtime = createReflexRuntimeServices({
    backend: hungryBackend(),
    clock: baseClock,
    scheduler,
    threatSource,
  });
  runtime.start();
  assert.ok(box.listener !== null);
  box.listener({
    kind: 'hostile-entity', id: 'zombie-1', priority: 'high', confidence: 0.9,
    target: { id: 'zombie-1', name: 'zombie', category: 'hostile' },
    position: { x: 3, y: 64, z: 0 }, relativeTo: 'self', source: 'protocol-observed', observedAt: baseClock.nowMs(),
    expiresAt: baseClock.nowMs() + 15000,
  });
  // Threat handling is scheduled asynchronously by ReflexEngine.start's subscription; let it settle.
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  runtime.stop();
  assert.ok(unsubscribed >= 1);
  runtime.dispose();
});

void test('reflex runtime errors from backend state are isolated and disabled without backend', async () => {
  const scheduler = createManualScheduler();
  const errors: string[] = [];
  const runtime = createReflexRuntimeServices({
    backend: { state: (): never => { throw new Error('backend down'); } },
    clock: baseClock,
    scheduler,
    logger: { debug: (): void => undefined, info: (): void => undefined, warn: (message: string): void => { errors.push(message); }, error: (): void => undefined },
  });
  runtime.start();
  const decision = await runtime.runCycleNow();
  assert.ok(typeof decision.action === 'string');
  assert.ok(runtime.snapshot().stateErrors >= 1);
  runtime.dispose();
  assert.equal(runtime.start(), false);
});
