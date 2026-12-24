import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { createGameEventBridge } from '../../src/runtime/backends/index.ts';
import type { GameEventEnvelope } from '../../src/runtime/backends/index.ts';
import { createSessionRuntime } from '../../src/app/session-runtime.ts';
import { nodePlatform } from '../../src/runtime/platform/node.ts';
import type { SessionIdentity } from '../../src/ports/index.ts';

const IDENTITY: SessionIdentity = Object.freeze({
  serverKey: 'example.test:25565',
  host: 'example.test',
  port: 25565,
  dimension: 'overworld',
});

function tick(): Promise<void> {
  return new Promise<void>((resolve) => { setImmediate(resolve); });
}

function createRawBackend(): EventEmitter {
  const raw = new EventEmitter();
  return Object.assign(raw, {
    state: (): Record<string, unknown> => ({
      inWorld: true, connected: true, dead: false, username: 'Bot', health: 20, food: 20, oxygen: 20,
      position: { x: 0, y: 64, z: 0 }, blockPosition: { x: 0, y: 64, z: 0 },
      game: { dimension: 'overworld', gameMode: 'survival' },
    }),
    inventory: (): Record<string, unknown> => ({ items: [], counts: {} }),
    observe: (): Record<string, unknown> => ({ nearbyEntities: { entities: [] } }),
    blocksAt: (): Record<string, unknown> => ({ blocks: [] }),
    findBlocks: (): Record<string, unknown> => ({ blocks: [] }),
    look: (): Record<string, unknown> => ({ ok: true }),
    move: (): Record<string, unknown> => ({ ok: true }),
    equip: (): Record<string, unknown> => ({ ok: true }),
    interact: (): Record<string, unknown> => ({ ok: true }),
    chat: (): Record<string, unknown> => ({ ok: true }),
    container: (): Record<string, unknown> => ({ open: false, slots: [] }),
    click: (): Record<string, unknown> => ({ ok: true }),
    recipes: (): Record<string, unknown> => ({ recipes: [] }),
    craftAtMenu: (): Record<string, unknown> => ({ ok: true }),
  });
}

void test('game event bridge forwards gameEvent/disconnected, tracks stats, and detaches on stop/dispose', async () => {
  const raw = createRawBackend();
  const events: GameEventEnvelope[] = [];
  const disconnected: unknown[] = [];
  const bridge = createGameEventBridge({
    backend: raw,
    clock: nodePlatform.clock,
    onEvent: (event) => { events.push(event); },
    onDisconnected: (info) => { disconnected.push(info); },
    enablePolling: false,
  });
  assert.equal(bridge.start(), true);
  assert.equal(bridge.start(), true);
  assert.equal(bridge.isRunning(), true);

  raw.emit('gameEvent', { type: 'chat', data: { at: '2026-01-01T00:00:00.000Z', sender: 'Alex', text: '<Alex> hello' } });
  raw.emit('gameEvent', { type: 'under_attack', data: { damage: 6, health: 8 } });
  raw.emit('gameEvent', { type: 'death', data: { position: { x: 0, y: 64, z: 0 } } });
  raw.emit('disconnected', { reason: 'socket closed' });
  raw.emit('gameEvent', { type: 'unknown-shape' });
  raw.emit('gameEvent', 'not-an-object');
  await tick();

  assert.equal(events.length, 5);
  assert.deepEqual(events.map((event) => event.type), ['chat', 'under_attack', 'death', 'disconnected', 'unknown-shape']);
  assert.deepEqual(events[0]?.data, { at: '2026-01-01T00:00:00.000Z', sender: 'Alex', text: '<Alex> hello' });
  assert.deepEqual(disconnected, [{ reason: 'socket closed' }]);
  assert.equal(bridge.stats().events, 5);

  bridge.stop();
  raw.emit('gameEvent', { type: 'chat', data: { text: 'after stop' } });
  await tick();
  assert.equal(events.length, 5);
  assert.equal(bridge.isRunning(), false);

  assert.equal(bridge.start(), true);
  raw.emit('gameEvent', { type: 'respawn', data: {} });
  await tick();
  assert.equal(events.length, 6);
  bridge.dispose();
  bridge.dispose();
  raw.emit('gameEvent', { type: 'chat', data: { text: 'after dispose' } });
  await tick();
  assert.equal(events.length, 6);
  assert.equal(bridge.start(), false);
});

void test('game event bridge polls a HeadlessMC-style client bridge for chat and health transitions', async () => {
  const scheduledBox: { callback: (() => void) | null } = { callback: null };
  let cancelled = 0;
  const chatLog = [{ at: '2026-01-01T00:00:01.000Z', sender: 'Alex', text: '<Alex> hi' }];
  const stateBox = { value: { inWorld: true, dead: false, health: 20, food: 20, position: { x: 0, y: 64, z: 0 } } };
  const raw = createRawBackend();
  Reflect.set(raw, 'bridge', {
    available: true,
    chat: () => Promise.resolve({ chatLog: [...chatLog] }),
    state: () => Promise.resolve(stateBox.value),
  });
  const events: GameEventEnvelope[] = [];
  const bridge = createGameEventBridge({
    backend: raw,
    clock: nodePlatform.clock,
    onEvent: (event) => { events.push(event); },
    scheduler: {
      every: (_intervalMs: number, callback: () => void): (() => void) => {
        scheduledBox.callback = callback;
        return (): void => { cancelled += 1; };
      },
    },
    pollIntervalMs: 1500,
  });
  assert.equal(bridge.start(), true);
  const scheduled = scheduledBox.callback;
  assert.ok(scheduled !== null);
  scheduled();
  await tick();
  await tick();
  assert.ok(events.some((event) => event.type === 'chat'));

  stateBox.value = { inWorld: true, dead: false, health: 12, food: 20, position: { x: 0, y: 64, z: 0 } };
  scheduled();
  await tick();
  await tick();
  assert.ok(events.some((event) => event.type === 'under_attack'));

  stateBox.value = { inWorld: true, dead: true, health: 0, food: 20, position: { x: 0, y: 64, z: 0 } };
  scheduled();
  await tick();
  await tick();
  assert.ok(events.some((event) => event.type === 'death'));

  bridge.dispose();
  assert.equal(cancelled, 1);
  assert.equal(bridge.start(), false);
});

void test('SessionRuntime attaches the game event bridge by default and forwards raw events until dispose', async () => {
  const raw = createRawBackend();
  const events: GameEventEnvelope[] = [];
  const runtime = await createSessionRuntime({
    core: { platform: nodePlatform },
    backend: raw,
    identity: IDENTITY,
    gameEvents: { onEvent: (event) => { events.push(event); }, enablePolling: false },
    idle: false,
  });
  try {
    const bridge = runtime.gameEvents;
    assert.ok(bridge !== null);
    assert.equal(runtime.services.gameEvents, bridge);
    assert.equal(bridge.isRunning(), false);
    runtime.start();
    assert.equal(bridge.isRunning(), true);

    raw.emit('gameEvent', { type: 'chat', data: { at: new Date().toISOString(), sender: 'Alex', text: '<Alex> hello' } });
    raw.emit('gameEvent', { type: 'under_attack', data: { damage: 6, health: 8, attacker: { name: 'zombie' } } });
    raw.emit('disconnected', { reason: 'connection lost' });
    await tick();
    await tick();
    assert.deepEqual(events.map((event) => event.type), ['chat', 'under_attack', 'disconnected']);
    // Game events are also pushed immediately into the protocol perception WorldModel.
    const now = nodePlatform.clock.nowMs();
    assert.ok(runtime.worldModel.signals(now).some((signal) => signal.kind === 'player-damaged'));
    assert.ok(runtime.worldModel.signals(now).some((signal) => signal.kind === 'chat'));
    assert.ok(runtime.worldModel.threats(now).some((threat) => threat.kind === 'hostile-entity' && threat.target.name === 'zombie'));

    await runtime.stop();
    assert.equal(bridge.isRunning(), false);
    raw.emit('gameEvent', { type: 'chat', data: { text: 'after stop' } });
    await tick();
    assert.equal(events.length, 3);
  } finally {
    await runtime.dispose();
  }
  raw.emit('gameEvent', { type: 'chat', data: { text: 'after dispose' } });
  await tick();
  assert.equal(events.length, 3);
});

void test('SessionRuntime allows disabling game events and omits the bridge without a backend', async () => {
  const raw = createRawBackend();
  const disabled = await createSessionRuntime({
    core: { platform: nodePlatform },
    backend: raw,
    identity: IDENTITY,
    gameEvents: false,
    idle: false,
  });
  try {
    assert.equal(disabled.gameEvents, null);
    assert.equal(disabled.services.gameEvents, null);
  } finally {
    await disabled.dispose();
  }
  const headless = await createSessionRuntime({ core: { platform: nodePlatform }, identity: IDENTITY, idle: false });
  try {
    assert.equal(headless.gameEvents, null);
  } finally {
    await headless.dispose();
  }
});
