import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  ActionContext,
  ClockPort,
  IdPort,
  SessionIdentity,
} from '../../src/ports/index.ts';
import { AgentError, CODES } from '../../src/shared/errors.ts';
import { WorldModel } from '../../src/modules/perception/index.ts';
import type { LiveContainerScanRequest } from '../../src/modules/acquisition/index.ts';
import type { RawBackendArgs } from '../../src/runtime/backends/raw-backend-types.ts';
import {
  RAW_BACKEND_METHOD_NAMES,
  isRawGameBackend,
  listRawBackendCapabilities,
  resolveBackend,
} from '../../src/runtime/backends/raw-backend-types.ts';
import {
  createBackendPerceptionBridge,
  createNavigationPorts,
  createNavigationServiceForBackend,
  createSessionBackendAdapter,
} from '../../src/runtime/backends/session-backend-adapter.ts';
import { createLiveContainerScannerPort } from '../../src/runtime/backends/search-ports.ts';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const IDENTITY: SessionIdentity = Object.freeze({
  serverKey: 'test-server',
  host: '127.0.0.1',
  port: 25565,
  dimension: 'overworld',
  worldId: 'test-world',
});

class FakeClock implements ClockPort {
  private now: number;

  constructor(start = 1_700_000_000_000) {
    this.now = start;
  }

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

class FakeIds implements IdPort {
  private next = 0;

  uuid(): string {
    this.next += 1;
    return `fake-task-${String(this.next)}`;
  }
}

interface ContextOptions {
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly traceId?: string;
}

function makeContext(options: ContextOptions = {}): ActionContext {
  return {
    identity: IDENTITY,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
    ...(options.traceId !== undefined ? { traceId: options.traceId } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, message = 'expected object'): Record<string, unknown> {
  assert.ok(isRecord(value), message);
  return value;
}

function asArray(value: unknown, message = 'expected array'): readonly unknown[] {
  assert.ok(Array.isArray(value), message);
  return value;
}

function numberField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number') assert.fail(`expected numeric field ${key}`);
  return value;
}

function syncErrorOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  assert.fail('expected function to throw');
}

async function expectAgentRejection(
  run: () => unknown,
  code: string,
): Promise<AgentError> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof AgentError, `expected AgentError(${code}), got ${String(caught)}`);
  assert.equal(caught.code, code);
  return caught;
}

interface CallRecord {
  readonly method: string;
  readonly args: unknown;
}

interface FakeRawOptions {
  readonly state?: Record<string, unknown>;
}

class FakeRawBackend {
  readonly calls: CallRecord[] = [];
  readonly failures = new Map<string, Error>();
  readonly blockOverrides = new Map<string, string>();
  readonly foundBlocks: { x: number; y: number; z: number; name: string }[] = [
    { x: 2, y: 64, z: 0, name: 'dirt' },
  ];
  readonly rayHit: { x: number; y: number; z: number } = { x: 1, y: 64, z: 1 };
  readonly nearbyEntities: unknown[] = [
    { id: 7, username: 'Alex', name: 'player', type: 'player', position: { x: 3, y: 64, z: 0 } },
  ];

  stateValue: Record<string, unknown>;
  lastYawDeg = 0;
  simulateMovement = false;

  constructor(options: FakeRawOptions = {}) {
    this.stateValue = options.state ?? {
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
      gameMode: 'survival',
      extra: { keep: true },
    };
  }

  private enter(method: string, args?: unknown): void {
    this.calls.push({ method, args });
    const failure = this.failures.get(method);
    if (failure !== undefined) throw failure;
  }

  callsOf(method: string): readonly unknown[] {
    return this.calls.filter((call) => call.method === method).map((call) => call.args);
  }

  lastArgs(method: string): Record<string, unknown> {
    const values = this.callsOf(method);
    assert.ok(values.length > 0, `expected ${method} to have been called`);
    return asRecord(values.at(-1), `expected ${method} args to be an object`);
  }

  setBlock(x: number, y: number, z: number, name: string): void {
    this.blockOverrides.set(`${String(x)},${String(y)},${String(z)}`, name);
  }

  blockNameAt(x: number, y: number, z: number): string {
    const override = this.blockOverrides.get(`${String(x)},${String(y)},${String(z)}`);
    if (override !== undefined) return override;
    return y < 64 ? 'stone' : 'air';
  }

  private blockRecord(x: number, y: number, z: number): Record<string, unknown> {
    const name = this.blockNameAt(x, y, z);
    const isAir = name === 'air' || name === 'cave_air';
    return {
      x,
      y,
      z,
      name,
      isAir,
      solid: !isAir,
      known: true,
    };
  }

  status(): unknown {
    this.enter('status');
    return { ok: true, connected: true, backend: 'fake' };
  }

  state(): unknown {
    this.enter('state');
    return this.cloneState();
  }

  private cloneState(): unknown {
    const position = this.stateValue['position'];
    return {
      ...this.stateValue,
      ...(isRecord(position) ? { position: { ...position } } : {}),
    };
  }

  observe(args: RawBackendArgs): unknown {
    this.enter('observe', args);
    return {
      ok: true,
      state: this.cloneState(),
      nearbyBlocks: { radius: 8, nonAir: 1 },
      nearbyEntities: { entities: this.nearbyEntities },
    };
  }

  inventory(): unknown {
    this.enter('inventory');
    return { ok: true, items: [{ name: 'dirt', count: 16 }], counts: { dirt: 16 } };
  }

  screen(): unknown {
    this.enter('screen');
    return { ok: true, screen: 'minecraft:chest', open: true, slots: [] };
  }

  connect(args: RawBackendArgs): unknown {
    this.enter('connect', args);
    return { ok: true, connected: true, ...args };
  }

  disconnect(args: RawBackendArgs): unknown {
    this.enter('disconnect', args);
    return { ok: true, disconnected: true, ...args };
  }

  chat(args: RawBackendArgs): unknown {
    this.enter('chat', args);
    return { ok: true, sent: true, message: args['message'] };
  }

  wait(args: RawBackendArgs): unknown {
    this.enter('wait', args);
    return { ok: true, waitedMs: args['ms'] ?? 0, source: 'raw-wait' };
  }

  stop(args: RawBackendArgs): unknown {
    this.enter('stop', args);
    return {
      ok: true,
      stopped: true,
      taskId: args['taskId'] ?? null,
      cancelReason: args['cancelReason'] ?? null,
      source: 'raw-stop',
    };
  }

  look(args: RawBackendArgs): unknown {
    this.enter('look', args);
    if (typeof args['yaw'] === 'number') this.lastYawDeg = args['yaw'];
    return { ok: true, yaw: args['yaw'] ?? null, pitch: args['pitch'] ?? null, x: args['x'] ?? null };
  }

  move(args: RawBackendArgs): unknown {
    this.enter('move', args);
    if (this.simulateMovement && args['forward'] === 1 && typeof args['durationMs'] === 'number') {
      const position = isRecord(this.stateValue['position']) ? this.stateValue['position'] : null;
      if (position === null) {
        return { ok: false, reason: 'NO_POSITION', message: 'fake has no position', state: this.state() };
      }
      const x = Number(position['x']);
      const y = Number(position['y']);
      const z = Number(position['z']);
      const radians = (this.lastYawDeg * Math.PI) / 180;
      const dx = Math.round(-Math.sin(radians));
      let dz = Math.round(Math.cos(radians));
      if (dx === 0 && dz === 0) dz = 1;
      const nextX = Math.floor(x) + dx;
      const nextZ = Math.floor(z) + dz;
      const nextY = Math.max(64, Math.floor(y) + (args['jump'] === true ? 1 : 0));
      this.stateValue = {
        ...this.stateValue,
        position: { x: nextX + 0.5, y: nextY, z: nextZ + 0.5 },
        onGround: true,
      };
      return { ok: true, state: this.state() };
    }
    return { ok: true, state: this.state() };
  }

  interact(args: RawBackendArgs): unknown {
    this.enter('interact', args);
    const action = typeof args['action'] === 'string' ? args['action'] : '';
    if (action === 'dig_block') {
      return { ok: true, action, broken: true, blockBefore: 'stone', blockAfter: 'air' };
    }
    if (action === 'place_block') {
      return { ok: true, action, placed: true, blockBefore: 'air', blockAfter: 'dirt' };
    }
    if (action === 'attack_entity') {
      return { ok: true, action, attacked: true, state: this.state() };
    }
    return { ok: true, action, used: true, state: this.state() };
  }

  click(args: RawBackendArgs): unknown {
    this.enter('click', args);
    return { ok: true, clicked: true, ...args };
  }

  equip(args: RawBackendArgs): unknown {
    this.enter('equip', args);
    return { ok: true, equipped: true, item: args['item'] ?? null, destination: args['destination'] ?? null };
  }

  findBlocks(args: RawBackendArgs): unknown {
    this.enter('findBlocks', args);
    return {
      ok: true,
      blocks: this.foundBlocks.map((block) => ({ ...block })),
      total: this.foundBlocks.length,
    };
  }

  raycast(args: RawBackendArgs): unknown {
    this.enter('raycast', args);
    return { ok: true, hit: { ...this.rayHit } };
  }

  blocksAt(args: RawBackendArgs): unknown {
    this.enter('blocksAt', args);
    const rawPositions = args['positions'];
    const positions = Array.isArray(rawPositions) ? rawPositions : [];
    return {
      ok: true,
      blocks: positions.map((entry) => {
        if (!isRecord(entry)) return { x: 0, y: 0, z: 0, name: 'air', isAir: true, solid: false, known: false };
        const x = Math.floor(Number(entry['x']));
        const y = Math.floor(Number(entry['y']));
        const z = Math.floor(Number(entry['z']));
        return this.blockRecord(x, y, z);
      }),
    };
  }

  blocksBox(args: RawBackendArgs): unknown {
    this.enter('blocksBox', args);
    const minX = Math.floor(Number(args['minX']));
    const maxX = Math.floor(Number(args['maxX']));
    const minY = Math.floor(Number(args['minY']));
    const maxY = Math.floor(Number(args['maxY']));
    const minZ = Math.floor(Number(args['minZ']));
    const maxZ = Math.floor(Number(args['maxZ']));
    const blocks: Record<string, unknown>[] = [];
    for (let x = minX; x <= maxX; x += 1) {
      for (let y = minY; y <= maxY; y += 1) {
        for (let z = minZ; z <= maxZ; z += 1) blocks.push(this.blockRecord(x, y, z));
      }
    }
    return { ok: true, blocks };
  }

  releaseNavigationControls(args?: RawBackendArgs): unknown {
    this.enter('releaseNavigationControls', args);
    return { ok: true, released: true };
  }
}

/* -------------------------------------------------------------------------- */
/* Type guard                                                                 */
/* -------------------------------------------------------------------------- */

void test('resolveBackend accepts structural backends and rejects invalid raw values', () => {
  assert.equal(isRawGameBackend({ chat: (): string => 'ok' }), true);
  assert.equal(isRawGameBackend({}), false);
  assert.equal(isRawGameBackend([]), false);
  assert.equal(isRawGameBackend(null), false);
  assert.equal(isRawGameBackend('state'), false);
  assert.equal(isRawGameBackend({ state: 'not-a-function' }), false);

  const resolved = resolveBackend({ state: (): null => null });
  assert.equal(typeof resolved.state, 'function');
  assert.ok(RAW_BACKEND_METHOD_NAMES.includes('interact'));
  assert.ok(RAW_BACKEND_METHOD_NAMES.includes('blocksAt'));
  assert.ok(RAW_BACKEND_METHOD_NAMES.includes('findBlocks'));

  const emptyError = syncErrorOf(() => resolveBackend({}));
  assert.ok(emptyError instanceof AgentError);
  assert.equal(emptyError.code, CODES.INVALID_ARGS);
  assert.match(emptyError.message, /no recognized raw backend methods/i);

  const nullError = syncErrorOf(() => resolveBackend(null));
  assert.ok(nullError instanceof AgentError);
  assert.equal(nullError.code, CODES.INVALID_ARGS);

  const capabilities = listRawBackendCapabilities({ look: (): null => null, chat: (): null => null });
  assert.ok(capabilities.includes('look'));
  assert.ok(capabilities.includes('chat'));
  assert.equal(capabilities.length, 2);
});

/* -------------------------------------------------------------------------- */
/* Host read-only, lifecycle, chat, wait                                      */
/* -------------------------------------------------------------------------- */

void test('host maps read-only probes, chat, lifecycle and ActionContext through raw methods', async () => {
  const fake = new FakeRawBackend();
  const clock = new FakeClock();
  const controller = new AbortController();
  const ctx = makeContext({
    traceId: 'trace-host',
    deadlineMs: clock.nowMs() + 60_000,
    signal: controller.signal,
  });
  const adapter = createSessionBackendAdapter({
    backend: fake,
    clock,
    identity: IDENTITY,
  });
  assert.equal(adapter.backend, resolveBackend(fake));
  assert.equal(adapter.identity, IDENTITY);
  assert.equal(adapter.host.defaultIdentity, IDENTITY);

  const status = asRecord(await adapter.host.status({}, ctx));
  assert.equal(status['backend'], 'fake');
  assert.equal(fake.callsOf('status').length, 1);

  const screen = asRecord(await adapter.host.screen({ slots: true, minimize: false }, ctx));
  assert.equal(screen['screen'], 'minecraft:chest');
  assert.equal(fake.callsOf('screen').length, 1);

  const stateObserved = asRecord(await adapter.host.observe({ action: 'state' }, ctx));
  assert.deepEqual(asRecord(stateObserved['position']), { x: 0.5, y: 64, z: 0.5 });
  assert.equal(fake.callsOf('state').length, 1);

  const blocksObserved = asRecord(await adapter.host.observe({
    action: 'blocks',
    radius: 6,
    blockTypes: ['dirt'],
    dimension: 'overworld',
  }, ctx));
  assert.equal(fake.callsOf('state').length, 1, 'observe blocks must not call state()');
  assert.equal(asRecord(blocksObserved['state'])['health'], 20);
  const obsArgs = fake.lastArgs('observe');
  assert.equal(obsArgs['action'], 'blocks');
  assert.equal(obsArgs['radius'], 6);
  assert.deepEqual(obsArgs['blockTypes'], ['dirt']);
  assert.equal(obsArgs['signal'], controller.signal);
  assert.equal(obsArgs['deadlineMs'], ctx.deadlineMs);
  assert.equal(obsArgs['traceId'], 'trace-host');

  const inventory = asRecord(await adapter.host.inventory({ action: 'summary' }, ctx));
  assert.equal(asArray(inventory['items']).length, 1);
  assert.equal(fake.callsOf('inventory').length, 1);

  const chat = asRecord(await adapter.host.chat({ message: 'hello / players' }, ctx));
  assert.equal(chat['message'], 'hello / players');
  const chatArgs = fake.lastArgs('chat');
  assert.equal(chatArgs['message'], 'hello / players');
  assert.equal(chatArgs['signal'], controller.signal);
  assert.equal(chatArgs['deadlineMs'], ctx.deadlineMs);

  const encoded = Buffer.from('你好世界', 'utf8').toString('base64');
  await adapter.host.chat({ messageBase64: encoded }, ctx);
  assert.equal(fake.lastArgs('chat')['message'], '你好世界');

  await adapter.host.connect({
    hostPort: 'example.org:25570',
    username: 'Bot',
    auth: 'offline',
    timeoutMs: 5000,
    mode: 'headlessmc',
    reconnect: true,
    forceProbe: true,
  }, ctx);
  const connectArgs = fake.lastArgs('connect');
  assert.equal(connectArgs['host'], 'example.org');
  assert.equal(connectArgs['port'], 25570);
  assert.equal(connectArgs['username'], 'Bot');
  assert.equal(connectArgs['auth'], 'offline');
  assert.equal(connectArgs['timeoutMs'], 5000);
  assert.equal(connectArgs['mode'], undefined, 'session routing options stay with SessionManager');
  assert.equal(connectArgs['reconnect'], undefined);
  assert.equal(connectArgs['signal'], controller.signal);

  await adapter.host.disconnect({ keepClient: true }, ctx);
  const disconnectArgs = fake.lastArgs('disconnect');
  assert.equal(disconnectArgs['keepClient'], true);
  assert.equal(disconnectArgs['signal'], controller.signal);
});

void test('host wait uses injected sleep/clock and supports defaultWaitMs, raw.wait fallback and stop cancellation', async () => {
  const fake = new FakeRawBackend();
  const clock = new FakeClock();
  const sleeps: number[] = [];
  const adapter = createSessionBackendAdapter({
    backend: fake,
    clock,
    defaultWaitMs: 250,
    sleep: (ms: number): Promise<void> => {
      sleeps.push(ms);
      clock.advance(ms);
      return Promise.resolve();
    },
  });
  const ctx = makeContext({ deadlineMs: clock.nowMs() + 60_000 });

  const result = asRecord(await adapter.host.wait({ ms: 1000 }, ctx));
  assert.equal(result['ok'], true);
  assert.equal(result['action'], 'wait');
  assert.equal(result['waitedMs'], 1000);
  assert.equal(result['waitedTicks'], 20);
  assert.deepEqual(sleeps, [1000]);
  assert.equal(fake.callsOf('wait').length, 0, 'injected sleep takes precedence over raw.wait');
  assert.equal(fake.callsOf('state').length, 1, 'fresh state is read after sleeping');

  const fallback = asRecord(await adapter.host.wait({}, ctx));
  assert.equal(fallback['waitedMs'], 250);
  assert.deepEqual(sleeps, [1000, 250]);

  await adapter.host.wait({ ticks: 3 }, ctx);
  assert.deepEqual(sleeps, [1000, 250, 150]);

  const rawWaitFake = new FakeRawBackend();
  const rawWaitAdapter = createSessionBackendAdapter({ backend: rawWaitFake, clock });
  const rawWaitResult = asRecord(await rawWaitAdapter.host.wait({ ms: 75 }, makeContext()));
  assert.equal(rawWaitResult['source'], 'raw-wait');
  const waitArgs = rawWaitFake.lastArgs('wait');
  assert.equal(waitArgs['ms'], 75);

  // Active wait is cancelled by host.stop; raw.stop is forwarded with mapped reason.
  const pendingFake = new FakeRawBackend();
  const waitStarted = Promise.withResolvers<undefined>();
  const pendingAdapter = createSessionBackendAdapter({
    backend: pendingFake,
    clock,
    sleep: async (_ms: number, signal?: AbortSignal): Promise<void> => {
      waitStarted.resolve(undefined);
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', (): void => {
          reject(new Error('aborted by signal'));
        }, { once: true });
      });
    },
  });
  const pendingWait = pendingAdapter.host.wait({ ms: 5000 }, makeContext({ traceId: 'wait-cancel' }));
  await waitStarted.promise;
  const stopResult = asRecord(await pendingAdapter.host.stop({ reason: 'cancel-now' }, makeContext()));
  assert.equal(stopResult['stopped'], true);
  assert.equal(stopResult['canceledOperations'], 1);
  const stopArgs = pendingFake.lastArgs('stop');
  assert.equal(stopArgs['cancelReason'], 'cancel-now');
  await expectAgentRejection(() => pendingWait, CODES.CANCELLED);
});

/* -------------------------------------------------------------------------- */
/* Host actions                                                               */
/* -------------------------------------------------------------------------- */

void test('host look/move map arguments and forward context', async () => {
  const fake = new FakeRawBackend();
  const clock = new FakeClock();
  const controller = new AbortController();
  const ctx = makeContext({
    signal: controller.signal,
    deadlineMs: clock.nowMs() + 10_000,
    traceId: 'trace-action',
  });
  const adapter = createSessionBackendAdapter({ backend: fake, clock });

  await adapter.host.look({ yaw: 90, pitch: -15 }, ctx);
  const lookArgs = fake.lastArgs('look');
  assert.equal(lookArgs['yaw'], 90);
  assert.equal(lookArgs['pitch'], -15);
  assert.equal(lookArgs['signal'], controller.signal);
  assert.equal(lookArgs['deadlineMs'], ctx.deadlineMs);
  assert.equal(lookArgs['traceId'], 'trace-action');

  await adapter.host.look({ target: { kind: 'position', x: 1, y: 64, z: 2 } }, ctx);
  const lookPositionArgs = fake.lastArgs('look');
  assert.equal(lookPositionArgs['x'], 1);
  assert.equal(lookPositionArgs['y'], 64);
  assert.equal(lookPositionArgs['z'], 2);

  await adapter.host.look({ target: { kind: 'entity', entityId: 7 } }, ctx);
  assert.equal(fake.lastArgs('look')['x'], 3);
  assert.equal(fake.lastArgs('look')['y'], 64);
  assert.equal(fake.lastArgs('look')['z'], 0);
  assert.ok(fake.callsOf('observe').length >= 1);

  await adapter.host.move({
    forward: 1,
    strafe: -1,
    jump: true,
    sneak: true,
    sprint: true,
    allowWater: true,
    emergencyEscape: true,
    durationMs: 500,
  }, ctx);
  const moveArgs = fake.lastArgs('move');
  assert.equal(moveArgs['forward'], 1);
  assert.equal(moveArgs['strafe'], -1);
  assert.equal(moveArgs['jump'], true);
  assert.equal(moveArgs['sneak'], true);
  assert.equal(moveArgs['sprint'], true);
  assert.equal(moveArgs['allowWater'], true);
  assert.equal(moveArgs['emergencyEscape'], true);
  assert.equal(moveArgs['durationMs'], 500);
  assert.equal(moveArgs['ticks'], undefined);
  assert.equal(moveArgs['signal'], controller.signal);

  await adapter.host.move({ back: 1, ticks: 4 }, ctx);
  const backArgs = fake.lastArgs('move');
  assert.equal(backArgs['forward'], -1);
  assert.equal(backArgs['ticks'], 4);
  assert.equal(backArgs['durationMs'], undefined, 'ticks take precedence over durationMs');

  await adapter.host.move({ jump: true }, ctx);
  assert.equal(fake.lastArgs('move')['durationMs'], 250, 'default open-loop duration is 250ms');
});

void test('host use/attack/dig/click map to raw interact/click actions', async () => {
  const fake = new FakeRawBackend();
  const clock = new FakeClock();
  const ctx = makeContext({ deadlineMs: clock.nowMs() + 10_000 });
  const adapter = createSessionBackendAdapter({ backend: fake, clock });

  // use held slot/offhand -> equip then use_item
  await adapter.host.use({ button: 'right', target: { kind: 'item', item: 'bread' }, holdMs: 100, offhand: false }, ctx);
  const useEquipArgs = fake.lastArgs('equip');
  assert.equal(useEquipArgs['item'], 'bread');
  assert.equal(useEquipArgs['destination'], 'hand');
  const useArgs = fake.lastArgs('interact');
  assert.equal(useArgs['action'], 'use_item');
  assert.equal(useArgs['holdTicks'], 2);
  assert.equal(useArgs['offhand'], false);

  await adapter.host.use({
    button: 'right',
    target: { kind: 'block', x: 1, y: 64, z: 0, face: 'north' },
  }, ctx);
  const useBlockArgs = fake.lastArgs('interact');
  assert.equal(useBlockArgs['action'], 'use_block');
  assert.equal(useBlockArgs['x'], 1);
  assert.equal(useBlockArgs['face'], 'north');

  const entityUse = await expectAgentRejection(
    () => adapter.host.use({ button: 'right', target: { kind: 'entity', entityId: 7 } }, ctx),
    CODES.UNSUPPORTED_BY_MODE,
  );
  assert.equal(asRecord(entityUse.details)['capability'], 'interact:use_entity');
  await expectAgentRejection(
    () => adapter.host.use({ button: 'left', target: { kind: 'held' } }, ctx),
    CODES.UNSUPPORTED_BY_MODE,
  );

  // attack loops times and maps player -> name selector
  const attackStart = fake.callsOf('interact').length;
  await adapter.host.attack({ entityId: 7, times: 2 }, ctx);
  assert.equal(fake.callsOf('interact').length - attackStart, 2);
  const attackArgs = fake.lastArgs('interact');
  assert.equal(attackArgs['action'], 'attack_entity');
  assert.equal(attackArgs['entityId'], 7);
  await adapter.host.attack({ player: 'Alex', radius: 6, times: 1 }, ctx);
  const playerAttackArgs = fake.lastArgs('interact');
  assert.equal(playerAttackArgs['name'], 'Alex');
  assert.equal(playerAttackArgs['radius'], 6);
  await expectAgentRejection(
    () => adapter.host.attack({ entityId: 7, times: 1, holdMs: 100 }, ctx),
    CODES.UNSUPPORTED_BY_MODE,
  );

  // dig block, nearest (findBlocks) and look (raycast)
  await adapter.host.dig({ target: { kind: 'block', x: 2, y: 63, z: 0 }, holdMs: 1500 }, ctx);
  const digArgs = fake.lastArgs('interact');
  assert.equal(digArgs['action'], 'dig_block');
  assert.equal(digArgs['x'], 2);
  assert.equal(digArgs['y'], 63);
  assert.equal(digArgs['timeoutMs'], 1500);

  await adapter.host.dig({ target: { kind: 'nearest', block: 'dirt', radius: 8 } }, ctx);
  const nearestArgs = fake.lastArgs('interact');
  assert.equal(nearestArgs['action'], 'dig_block');
  assert.equal(nearestArgs['expectedBlock'], 'dirt');
  assert.equal(nearestArgs['x'], 2);
  assert.equal(fake.lastArgs('findBlocks')['radius'], 8);

  await adapter.host.dig({ target: { kind: 'look' } }, ctx);
  const lookDigArgs = fake.lastArgs('interact');
  assert.equal(lookDigArgs['x'], 1);
  assert.equal(lookDigArgs['y'], 64);
  assert.equal(lookDigArgs['z'], 1);
  assert.equal(fake.callsOf('raycast').length, 1);

  await expectAgentRejection(
    () => adapter.host.dig({ target: { kind: 'block', x: 1, y: 63, z: 0 }, allowDrop: false }, ctx),
    CODES.UNSUPPORTED_BY_MODE,
  );

  // click mode conversion
  await adapter.host.click({ slot: 4, button: 'left', mode: 'shift' }, ctx);
  const shiftClick = fake.lastArgs('click');
  assert.equal(shiftClick['slot'], 4);
  assert.equal(shiftClick['mode'], 'shift');
  assert.equal(shiftClick['button'], 0);

  await adapter.host.click({ slot: 4, button: 'right', mode: 'click' }, ctx);
  const rightClick = fake.lastArgs('click');
  assert.equal(rightClick['mode'], 'right');
  assert.equal(rightClick['button'], 1);

  await adapter.host.click({ slot: 4, button: 'left', mode: 'number_key', key: 5 }, ctx);
  const keyClick = fake.lastArgs('click');
  assert.equal(keyClick['mode'], 'number_key');
  assert.equal(keyClick['button'], 5);

  await adapter.host.click({ elementId: 11, button: 'right', mode: 'click' }, ctx);
  const elementClick = fake.lastArgs('click');
  assert.equal(elementClick['elementId'], 11);
  assert.equal(elementClick['button'], 1);

  await expectAgentRejection(
    () => adapter.host.click({ slot: 4, button: 'middle', mode: 'click' }, ctx),
    CODES.UNSUPPORTED_BY_MODE,
  );
});

void test('host inventory actions map equip/eat/drop through raw backend', async () => {
  const fake = new FakeRawBackend();
  const clock = new FakeClock();
  const ctx = makeContext();
  const adapter = createSessionBackendAdapter({ backend: fake, clock });

  await adapter.host.inventory({ action: 'equip', item: 'iron_pickaxe', destination: 'hand' }, ctx);
  const equipArgs = fake.lastArgs('equip');
  assert.equal(equipArgs['item'], 'iron_pickaxe');
  assert.equal(equipArgs['destination'], 'hand');

  await adapter.host.inventory({ action: 'eat', item: 'bread', holdMs: 500 }, ctx);
  assert.equal(fake.lastArgs('equip')['item'], 'bread');
  const eatArgs = fake.lastArgs('interact');
  assert.equal(eatArgs['action'], 'use_item');
  assert.equal(eatArgs['holdTicks'], 10);
  assert.equal(eatArgs['offhand'], false);

  await adapter.host.inventory({ action: 'drop', item: 'dirt', count: 3 }, ctx);
  assert.equal(fake.lastArgs('equip')['item'], 'dirt');
  const dropArgs = fake.lastArgs('interact');
  assert.equal(dropArgs['action'], 'drop_item');
  assert.equal(dropArgs['count'], 3);
  assert.equal(dropArgs['all'], undefined);

  await adapter.host.inventory({ action: 'drop', slot: 9, all: true }, ctx);
  const dropAllArgs = fake.lastArgs('interact');
  assert.equal(dropAllArgs['all'], true);
  assert.equal(fake.lastArgs('equip')['slot'], 9);
});

/* -------------------------------------------------------------------------- */
/* Errors, aborts, deadlines                                                  */
/* -------------------------------------------------------------------------- */

void test('all 15 host methods reject a pre-aborted ActionContext before touching the raw backend', async () => {
  const fake = new FakeRawBackend();
  const clock = new FakeClock();
  const adapter = createSessionBackendAdapter({ backend: fake, clock });
  const controller = new AbortController();
  controller.abort('owner-stop');
  const ctx = makeContext({ signal: controller.signal });

  const calls: readonly (() => Promise<unknown>)[] = [
    () => adapter.host.status({}, ctx),
    () => adapter.host.connect({}, ctx),
    () => adapter.host.disconnect({}, ctx),
    () => adapter.host.chat({ message: 'x' }, ctx),
    () => adapter.host.wait({ ms: 10 }, ctx),
    () => adapter.host.stop({}, ctx),
    () => adapter.host.look({ yaw: 0 }, ctx),
    () => adapter.host.move({ forward: 1 }, ctx),
    () => adapter.host.use({ button: 'right' }, ctx),
    () => adapter.host.attack({ entityId: 7, times: 1 }, ctx),
    () => adapter.host.dig({ target: { kind: 'block', x: 1, y: 63, z: 0 } }, ctx),
    () => adapter.host.click({ slot: 0, button: 'left', mode: 'click' }, ctx),
    () => adapter.host.screen({ slots: true, minimize: false }, ctx),
    () => adapter.host.observe({ action: 'state' }, ctx),
    () => adapter.host.inventory({ action: 'summary' }, ctx),
  ];
  for (const call of calls) {
    await expectAgentRejection(call, CODES.CANCELLED);
  }
  assert.equal(fake.calls.length, 0);
});

void test('host normalizes backend errors, preserves AgentError codes, enforces deadline and missing capabilities', async () => {
  const fake = new FakeRawBackend();
  const clock = new FakeClock();
  const adapter = createSessionBackendAdapter({ backend: fake, clock, identity: IDENTITY });

  fake.failures.set('chat', new Error('backend exploded'));
  const generic = await expectAgentRejection(() => adapter.host.chat({ message: 'x' }, makeContext()), CODES.BACKEND_ERROR);
  assert.match(generic.message, /backend exploded/);
  assert.equal(asRecord(generic.details)['action'], 'chat');

  const legacyError = new AgentError(CODES.NOT_IN_WORLD, 'player is dead');
  fake.failures.set('look', legacyError);
  const preserved = await expectAgentRejection(() => adapter.host.look({ yaw: 1 }, makeContext()), CODES.NOT_IN_WORLD);
  assert.equal(preserved, legacyError);

  const past = makeContext({ deadlineMs: clock.nowMs() - 1 });
  await expectAgentRejection(() => adapter.host.chat({ message: 'x' }, past), CODES.TIMEOUT);

  // Abort during an in-flight raw call settles as CANCELLED.
  const pendingRaw = {
    chat: (): Promise<never> => new Promise<never>(() => undefined),
  };
  const pendingAdapter = createSessionBackendAdapter({ backend: pendingRaw, clock });
  const controller = new AbortController();
  const pending = pendingAdapter.host.chat({ message: 'slow' }, makeContext({ signal: controller.signal }));
  controller.abort('cancel-in-flight');
  await expectAgentRejection(() => pending, CODES.CANCELLED);

  // Missing capabilities are explicit; lifecycle errors name SessionManager.
  const partial = { state: (): unknown => ({ position: { x: 0.5, y: 64, z: 0.5 } }) };
  const partialAdapter = createSessionBackendAdapter({ backend: partial, clock });
  const unsupportedChat = await expectAgentRejection(() => partialAdapter.host.chat({ message: 'x' }, makeContext()), CODES.UNSUPPORTED_BY_MODE);
  assert.equal(asRecord(unsupportedChat.details)['capability'], 'chat');
  const lifecycle = await expectAgentRejection(() => partialAdapter.host.connect({}, makeContext()), CODES.UNSUPPORTED_BY_MODE);
  assert.equal(asRecord(lifecycle.details)['lifecycleOwner'], 'SessionManager');
  const noStop = await partialAdapter.host.stop({}, makeContext());
  assert.equal(asRecord(noStop)['backendStopSupported'], false);
});

/* -------------------------------------------------------------------------- */
/* Navigation ports + service                                                 */
/* -------------------------------------------------------------------------- */

void test('navigation ports map world/mover/blockOps/inventory and construct a usable NavigationService', async () => {
  const fake = new FakeRawBackend();
  fake.simulateMovement = true;
  const clock = new FakeClock();
  const ids = new FakeIds();
  const sleeps: number[] = [];
  const adapter = createSessionBackendAdapter({
    backend: fake,
    clock,
    ids,
    sleep: (ms: number): Promise<void> => {
      sleeps.push(ms);
      clock.advance(ms);
      return Promise.resolve();
    },
  });

  const service = adapter.createNavigationService({
    config: { allowBreak: false, allowPlace: false },
    pathfinder: { allowBreak: false, allowPlace: false },
  });
  const gotoResult = await service.goto({
    target: { kind: 'position', x: 3, y: 64, z: 0 },
    range: 0.5,
    timeoutMs: 10_000,
    stepMs: 50,
  }, makeContext({ deadlineMs: clock.nowMs() + 20_000 }));
  assert.equal(gotoResult.ok, true, `${gotoResult.reason ?? ''}: ${gotoResult.message ?? ''}`);
  assert.equal(gotoResult.state, 'completed');
  assert.ok(fake.callsOf('look').length > 0, 'goto should call raw look');
  assert.ok(fake.callsOf('move').length > 0, 'goto should call raw move');
  const firstMove = fake.callsOf('move')[0];
  assert.equal(asRecord(firstMove)['forward'], 1);
  assert.equal(typeof asRecord(firstMove)['durationMs'], 'number');
  assert.equal(asRecord(firstMove)['signal'] instanceof AbortSignal, true);
  assert.equal(asRecord(fake.callsOf('look')[0])['yaw'], -90);

  const ports = adapter.navigation;
  const state = await ports.world.state();
  assert.ok(state !== null && state !== undefined, 'expected world state');
  assert.equal(state.dimension, 'overworld');
  assert.equal(asRecord(state.position)['y'], 64);

  const entityResult = await ports.world.entities?.({ radius: 12 });
  assert.equal(asArray(asRecord(entityResult)['entities']).length, 1);
  assert.ok(fake.callsOf('observe').length >= 1, 'entities falls back to raw.observe');
  const box = await ports.world.blocksBox?.({ minX: 0, maxX: 1, minY: 63, maxY: 64, minZ: 0, maxZ: 0 });
  assert.equal(asArray(asRecord(box)['blocks']).length, 4);
  assert.ok(fake.callsOf('blocksBox').length >= 1);
  const found = await ports.world.findBlocks?.({ blocks: ['stone'], radius: 5, maxCount: 2 });
  assert.equal(asArray(asRecord(found)['blocks']).length, 1);

  const dig = await ports.blockOps.dig({ x: 2, y: 63, z: 0, expectedName: 'stone', taskId: 'task-9', reason: 'nav' });
  assert.equal(dig?.broken, true);
  const digArgs = fake.lastArgs('interact');
  assert.equal(digArgs['action'], 'dig_block');
  assert.equal(digArgs['expectedBlock'], 'stone');
  assert.equal(digArgs['taskId'], 'task-9');
  assert.equal(digArgs['reason'], 'nav');

  const placed = await ports.blockOps.placeBlock({ x: 2, y: 64, z: 0, face: 'up', taskId: 'task-10' });
  assert.equal(placed?.placed, true);
  assert.equal(fake.lastArgs('interact')['action'], 'place_block');

  const materials = await ports.inventory.materials();
  assert.deepEqual(asArray(materials)[0], { name: 'dirt', count: 16 });
  const equipped = await ports.inventory.equip?.({ item: 'dirt', destination: 'hand' });
  assert.equal(equipped?.ok, true);
  assert.equal(fake.lastArgs('equip')['item'], 'dirt');

  await ports.mover.look({ yaw: 30, pitch: 5 });
  assert.equal(fake.lastArgs('look')['yaw'], 30);
  await ports.mover.move({ forward: 1, durationMs: 100, signal: new AbortController().signal });
  assert.equal(fake.callsOf('move').at(-1) !== undefined, true);
  await ports.mover.jump?.();
  const jumpArgs = fake.lastArgs('move');
  assert.equal(jumpArgs['jump'], true);
  assert.equal(jumpArgs['durationMs'], 50);
  await ports.mover.release?.();
  assert.ok(fake.callsOf('releaseNavigationControls').length >= 1);

  const standalone = createNavigationServiceForBackend({
    backend: fake,
    clock,
    ids,
    sleep: (ms: number): Promise<void> => {
      clock.advance(ms);
      return Promise.resolve();
    },
    config: { allowBreak: false, allowPlace: false },
  });
  assert.equal(standalone.status().state, 'idle');
  assert.ok(sleeps.length >= 0);

  const portsOnly = createSessionBackendAdapter({ backend: fake, clock, ids, identity: IDENTITY });
  assert.equal(portsOnly.navigation.world, portsOnly.navigation.world);
  assert.equal(portsOnly.observe, portsOnly.world);
});

void test('navigation ports report missing raw capabilities and enforce pointer signal cancellation', async () => {
  const partial = {
    state: (): unknown => ({
      position: { x: 0.5, y: 64, z: 0.5 },
      dimension: 'overworld',
      inWorld: true,
      health: 20,
      oxygen: 300,
      onGround: true,
    }),
  };
  const ports = createNavigationPorts(partial);
  assert.equal('blocksBox' in ports.world, false);
  assert.equal('entities' in ports.world, false);
  assert.equal('findBlocks' in ports.world, false);
  await expectAgentRejection(() => ports.world.blocksAt({ positions: [] }), CODES.UNSUPPORTED_BY_MODE);
  const lookThrown = syncErrorOf(() => ports.mover.look({ yaw: 0 }));
  assert.ok(lookThrown instanceof AgentError);
  assert.equal(lookThrown.code, CODES.UNSUPPORTED_BY_MODE);
  await expectAgentRejection(() => ports.mover.move({ forward: 1 }), CODES.UNSUPPORTED_BY_MODE);
  await expectAgentRejection(() => ports.blockOps.dig({ x: 0, y: 63, z: 0 }), CODES.UNSUPPORTED_BY_MODE);
  await expectAgentRejection(() => ports.blockOps.placeBlock({ x: 0, y: 64, z: 0 }), CODES.UNSUPPORTED_BY_MODE);
  await expectAgentRejection(() => ports.inventory.materials(), CODES.UNSUPPORTED_BY_MODE);
  await expectAgentRejection(() => ports.inventory.equip?.({ item: 'dirt' }), CODES.UNSUPPORTED_BY_MODE);
  await expectAgentRejection(() => ports.mover.release?.(), CODES.UNSUPPORTED_BY_MODE);
  const setControlThrown = syncErrorOf(() => ports.mover.setControl?.({ forward: 1 }));
  assert.ok(setControlThrown instanceof AgentError);
  assert.equal(setControlThrown.code, CODES.UNSUPPORTED_BY_MODE);

  // A signal already aborted on a navigation request rejects without calling raw move.
  const fake = new FakeRawBackend();
  const cancelPorts = createNavigationPorts(fake);
  const aborted = new AbortController();
  aborted.abort('nav-cancel');
  await expectAgentRejection(
    () => cancelPorts.blockOps.dig({ x: 0, y: 63, z: 0, signal: aborted.signal }),
    CODES.CANCELLED,
  );
  await expectAgentRejection(
    () => cancelPorts.mover.move({ forward: 1, signal: aborted.signal }),
    CODES.CANCELLED,
  );
  assert.equal(fake.callsOf('move').length, 0);
  assert.equal(fake.callsOf('interact').length, 0);

  // Invalid raw backend is rejected before wiring.
  const invalid = syncErrorOf(() => createNavigationPorts({}));
  assert.ok(invalid instanceof AgentError);
  assert.equal(invalid.code, CODES.INVALID_ARGS);
});

void test('host.stop cancels NavigationService tasks created or registered by the adapter', async () => {
  const fake = new FakeRawBackend();
  fake.simulateMovement = true;
  const clock = new FakeClock();
  const adapter = createSessionBackendAdapter({
    backend: fake,
    clock,
    ids: new FakeIds(),
    sleep: (ms: number): Promise<void> => {
      clock.advance(ms);
      return Promise.resolve();
    },
  });
  const service = adapter.createNavigationService({
    config: { allowBreak: false, allowPlace: false },
    pathfinder: { allowBreak: false, allowPlace: false },
  });
  const started = await service.goto({
    target: { kind: 'position', x: 12, y: 64, z: 0 },
    range: 0.5,
    timeoutMs: 20_000,
    stepMs: 50,
    background: true,
  }, makeContext({ deadlineMs: clock.nowMs() + 30_000 }));
  assert.equal(started.running, true);
  const taskId = started.taskId;
  assert.ok(taskId !== undefined, 'background goto should return a taskId');
  const stopResult = asRecord(await adapter.host.stop({ taskId, reason: 'cancel-nav' }, makeContext()));
  assert.equal(stopResult['stopped'], true);
  assert.equal(stopResult['navigationTasksStopped'], 1);
  assert.equal(stopResult['taskId'], taskId);
  assert.equal(service.getTask(taskId)?.state, 'cancelled');
  const stopArgs = fake.lastArgs('stop');
  assert.equal(stopArgs['taskId'], taskId);
  assert.equal(stopArgs['cancelReason'], 'cancel-nav');

  const external = createNavigationServiceForBackend({
    backend: fake,
    clock,
    ids: new FakeIds(),
    sleep: (ms: number): Promise<void> => {
      clock.advance(ms);
      return Promise.resolve();
    },
    config: { allowBreak: false, allowPlace: false },
  });
  adapter.registerNavigationService(external);
  const idleStop = asRecord(await adapter.host.stop({ reason: 'idle-stop' }, makeContext()));
  assert.equal(idleStop['navigationTasksStopped'], 0);
  assert.equal(idleStop['canceledOperations'], 0);
});

/* -------------------------------------------------------------------------- */
/* Perception / WorldModel bridge                                             */
/* -------------------------------------------------------------------------- */

void test('observeState and readBlockSamples normalize raw observations without fabricating data', async () => {
  const rawBackend = {
    state: (): unknown => ({
      position: { x: 1.25, y: 64, z: -2.5 },
      dimension: 'minecraft:overworld',
      inWorld: true,
      health: 17,
      food: 16,
      oxygen: 250,
      onGround: true,
      inWater: true,
      inLava: false,
      dead: false,
      custom: { keep: true },
    }),
    blocksAt: (args: RawBackendArgs): unknown => {
      const positions = asArray(args['positions']);
      return {
        blocks: positions.map((entry) => {
          const pos = asRecord(entry);
          const x = numberField(pos, 'x');
          const y = numberField(pos, 'y');
          const z = numberField(pos, 'z');
          if (x === 2) return { x, y, z, name: 'oak_log', properties: { axis: 'y', stage: 1, bad: { nested: true } }, tags: ['minecraft:logs'], state: { persistent: true } };
          if (x === 3) return { x, y, z, name: 'air' };
          if (x === 4) return { x, y, z };
          return { x, y, z, name: 'minecraft:stone' };
        }),
      };
    },
  };
  const clock = new FakeClock();
  const bridge = createBackendPerceptionBridge(rawBackend, clock);
  const ctx = makeContext({ deadlineMs: clock.nowMs() + 5000 });

  const stateObs = await bridge.observeState(ctx);
  assert.equal(stateObs.available, true);
  assert.ok(stateObs.state !== null);
  assert.deepEqual(stateObs.state.position, { x: 1.25, y: 64, z: -2.5 });
  assert.equal(stateObs.state.dimension, 'minecraft:overworld');
  assert.equal(stateObs.state.health, 17);
  assert.equal(stateObs.state.food, 16);
  assert.equal(stateObs.state.inWater, true);
  assert.equal(stateObs.state.onGround, true);
  assert.deepEqual(asRecord(stateObs.state.raw)['custom'], { keep: true });
  assert.equal(stateObs.observedAt, clock.nowMs());

  const sampleObs = await bridge.readBlockSamples({
    positions: [
      { x: 1, y: 63, z: 0 },
      { x: 2, y: 64, z: 0 },
      { x: 3, y: 64, z: 0 },
      { x: 4, y: 64, z: 0 },
    ],
  }, ctx);
  assert.equal(sampleObs.available, true);
  assert.equal(sampleObs.skipped, 1);
  assert.equal(sampleObs.samples.length, 3);
  const first = sampleObs.samples[0];
  assert.ok(first !== undefined);
  assert.equal(first.name, 'minecraft:stone');
  assert.deepEqual(first.position, { x: 1, y: 63, z: 0 });
  const log = sampleObs.samples[1];
  assert.ok(log !== undefined);
  assert.equal(log.name, 'oak_log');
  assert.deepEqual(log.properties, { axis: 'y', stage: 1 });
  assert.deepEqual(log.tags, ['minecraft:logs']);
  assert.deepEqual(log.state, { persistent: true });
  const air = sampleObs.samples[2];
  assert.ok(air !== undefined);
  assert.equal(air.name, 'air');

  // bounds without blocksBox falls back to enumerating blocksAt positions
  const boundsObs = await bridge.readBlockSamples({
    bounds: { min: { x: 1, y: 63, z: 0 }, max: { x: 1, y: 64, z: 0 } },
  }, ctx);
  assert.equal(boundsObs.available, true);
  assert.equal(boundsObs.samples.length, 2);

  // empty positions short-circuits without calling raw.blocksAt
  const emptyObs = await bridge.readBlockSamples({ positions: [] }, ctx);
  assert.equal(emptyObs.available, true);
  assert.equal(emptyObs.samples.length, 0);

  const missingBridge = createBackendPerceptionBridge({ state: rawBackend.state }, clock);
  const missingBlocks = await missingBridge.readBlockSamples({ positions: [{ x: 0, y: 0, z: 0 }] }, ctx);
  assert.equal(missingBlocks.available, false);
  assert.equal(missingBlocks.samples.length, 0);
  assert.match(missingBlocks.reason ?? '', /blocksAt/);

  const noState = createBackendPerceptionBridge({ chat: (): null => null }, clock);
  const unavailable = await noState.observeState(ctx);
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.state, null);
  assert.match(unavailable.reason ?? '', /state capability/);
});

void test('syncWorldModel ingests real state and block samples and reports unavailable capabilities', async () => {
  const clock = new FakeClock();
  const rawBackend = {
    state: (): unknown => ({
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
    }),
    blocksAt: (args: RawBackendArgs): unknown => {
      const positions = asArray(args['positions']);
      return {
        blocks: positions.map((entry, index) => {
          const pos = asRecord(entry);
          const name = index === 0 ? 'stone' : index === 1 ? 'oak_log' : 'air';
          return { x: pos['x'], y: pos['y'], z: pos['z'], name };
        }),
      };
    },
  };
  const bridge = createBackendPerceptionBridge(rawBackend, clock);
  const world = new WorldModel({ clock });
  const result = await bridge.syncWorldModel(world, makeContext(), {
    positions: [
      { x: 0, y: 63, z: 0 },
      { x: 1, y: 64, z: 0 },
      { x: 0, y: 64, z: 0 },
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.stateAvailable, true);
  assert.equal(result.stateApplied, true);
  assert.equal(result.blocksRequested, true);
  assert.equal(result.blocksAvailable, true);
  assert.equal(result.blockSamples, 3);
  assert.equal(result.blocksIngested, true);
  assert.equal(world.signals().length, 1);
  const featureQuery = world.query('feature');
  assert.ok(featureQuery.sampleCount >= 2);
  const blockQuery = world.query('block', { maxBlocks: 10 });
  assert.ok(blockQuery.total >= 2);

  const noCapabilities = createBackendPerceptionBridge({ chat: (): null => null }, clock);
  const emptyWorld = new WorldModel({ clock });
  const skipped = await noCapabilities.syncWorldModel(emptyWorld, makeContext(), {
    positions: [{ x: 0, y: 64, z: 0 }],
  });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.stateAvailable, false);
  assert.equal(skipped.blocksAvailable, false);
  assert.equal(skipped.blockSamples, 0);
  assert.equal(skipped.blocksIngested, false);
  assert.ok(skipped.reasons.length >= 2);
  assert.equal(emptyWorld.signals().length, 0);
});

/* -------------------------------------------------------------------------- */
/* Optional search/live-container port                                       */
/* -------------------------------------------------------------------------- */

void test('live container scanner locates containers and normalizes injected container snapshots', async () => {
  const fake = new FakeRawBackend();
  fake.foundBlocks.splice(0, fake.foundBlocks.length,
    { x: 1, y: 64, z: 0, name: 'chest' },
    { x: 30, y: 64, z: 0, name: 'barrel' },
  );
  const clock = new FakeClock();
  const requests: { readonly block: string; readonly x: number; readonly y: number; readonly z: number }[] = [];
  const scanner = createLiveContainerScannerPort(fake, clock, {
    readContainer: (request): unknown => {
      requests.push({
        block: request.block,
        x: request.position.x,
        y: request.position.y,
        z: request.position.z,
      });
      return {
        open: true,
        slots: [
          { index: 0, item: { name: 'diamond', count: 2 } },
          { index: 1, item: { name: 'minecraft:iron_ingot', count: 5 } },
          { index: 2, isPlayerSlot: true, item: { name: 'dirt', count: 64 } },
          { index: 3, empty: true },
        ],
      };
    },
  });
  assert.equal(scanner.available, true);
  const request: LiveContainerScanRequest = {
    scopeKey: 'test-server|overworld',
    scope: { serverKey: 'test-server', dimension: 'overworld' },
    item: 'diamond',
    minCount: 1,
    origin: { x: 0.5, y: 64, z: 0.5 },
    radius: 8,
    limit: 10,
  };
  const rows = await scanner.scanLoadedContainers(request, makeContext());
  assert.deepEqual(requests, [{ block: 'chest', x: 1, y: 64, z: 0 }]);
  assert.equal(rows.length, 2);
  const diamond = rows.find((row) => row.itemId === 'diamond');
  assert.ok(diamond !== undefined);
  assert.equal(diamond.count, 2);
  assert.deepEqual(diamond.containerPos, { x: 1, y: 64, z: 0 });
  assert.equal(diamond.containerPosKey, '1,64,0');
  assert.equal(diamond.containerType, 'chest');
  assert.equal(diamond.scopeKey, 'test-server|overworld');
  assert.equal(diamond.source, 'live_scan');
  assert.ok(rows.some((row) => row.itemId === 'iron_ingot' && row.count === 5));
  assert.equal(rows.some((row) => row.itemId === 'dirt'), false);

  const missingReader = createLiveContainerScannerPort(fake, clock);
  assert.equal(missingReader.available, false);
  assert.match(missingReader.reason ?? '', /container reader/i);
  const empty = await missingReader.scanLoadedContainers(request, makeContext());
  assert.equal(empty.length, 0);

  const missingFind = createLiveContainerScannerPort({ state: (): unknown => fake.state() }, clock, {
    readContainer: (): unknown => ({ open: false }),
  });
  assert.equal(missingFind.available, false);
  assert.match(missingFind.reason ?? '', /findBlocks/);
});
