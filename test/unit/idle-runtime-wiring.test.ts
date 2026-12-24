import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createIdleContainersPort,
  createIdleFurnacesPort,
  createIdleMiningPort,
  createIdleRestPort,
  createIdleRuntimeServices,
  createIdleScriptsPort,
} from '../../src/runtime/backends/index.ts';
import type {
  IdleNavigationServiceLike,
  IdleRuntimeTimerScheduler,
} from '../../src/runtime/backends/index.ts';
import { createSessionRuntime } from '../../src/app/session-runtime.ts';
import type { GotoArgs } from '../../src/modules/navigation/index.ts';
import type { ClockPort, IdPort, LoggerPort, PlatformPorts, SessionIdentity } from '../../src/ports/index.ts';

const IDENTITY: SessionIdentity = Object.freeze({
  serverKey: 'Idle-Test',
  host: '127.0.0.1',
  port: 25565,
  dimension: 'minecraft:Overworld',
  worldId: 'Idle Save',
});

void test('idle containers port scans raw container blocks and inspects through the injected snapshot reader', async () => {
  const requests: { position: { x: number; y: number; z: number }; block: string; scopeKey: string; scope: unknown }[] = [];
  const raw = {
    findBlocks: (): unknown => ({
      ok: true,
      blocks: [
        { x: 1, y: 64, z: 2, name: 'chest' },
        { pos: { x: 3, y: 64, z: 4 }, name: 'barrel' },
        { x: 'bad', y: 64, z: 2 },
      ],
    }),
    blocksAt: (): unknown => ({ blocks: [{ name: 'chest' }] }),
  };
  const port = createIdleContainersPort({
    backend: raw,
    identity: IDENTITY,
    scopeKey: 'idle-test|overworld|Idle%20Save',
    readContainer: (request) => {
      requests.push(request);
      return Promise.resolve({
        open: true,
        slots: [
          { index: 0, item: null },
          { index: 27, item: { name: 'iron_ingot', count: 5 } },
          { index: 28, item: { name: 'coal', count: 2 } },
        ],
      });
    },
  });
  assert.ok(port !== null);
  const scanned = await port.scan({ radius: 12, maxCount: 4 });
  const scanRecord = scanned as { ok: boolean; containers: { pos: { x: number; y: number; z: number }; name: string; indexed: boolean }[] };
  assert.equal(scanRecord.ok, true);
  assert.deepEqual(scanRecord.containers.map((entry) => entry.pos), [{ x: 1, y: 64, z: 2 }, { x: 3, y: 64, z: 4 }]);
  const firstContainer = scanRecord.containers[0];
  assert.ok(firstContainer);
  assert.equal(firstContainer.name, 'chest');
  assert.equal(firstContainer.indexed, false);

  const inspected = await port.inspect({ x: 1, y: 64, z: 2, timeoutMs: 5000 });
  const inspectRecord = inspected as {
    ok: boolean;
    inspected: { pos: { x: number; y: number; z: number }; block: string; totalItems: number; items: { name: string; count: number }[] }[];
    inspectedCount: number;
  };
  assert.equal(inspectRecord.ok, true);
  assert.equal(inspectRecord.inspectedCount, 1);
  const firstInspected = inspectRecord.inspected[0];
  assert.ok(firstInspected);
  assert.equal(firstInspected.block, 'chest');
  assert.equal(firstInspected.totalItems, 7);
  assert.deepEqual(firstInspected.items, [{ name: 'iron_ingot', count: 5 }, { name: 'coal', count: 2 }]);
  assert.equal(requests.length, 1);
  const firstRequest = requests[0];
  assert.ok(firstRequest);
  assert.deepEqual(firstRequest.position, { x: 1, y: 64, z: 2 });
  assert.equal(firstRequest.scopeKey, 'idle-test|overworld|Idle%20Save');

  const failing = createIdleContainersPort({
    backend: raw,
    identity: IDENTITY,
    readContainer: () => Promise.reject(new Error('container denied')),
  });
  assert.ok(failing !== null);
  const failed = await failing.inspect({ x: 1, y: 64, z: 2, timeoutMs: 1000 });
  assert.equal((failed as { ok: boolean }).ok, false);
  assert.equal((failed as { reason: string }).reason, 'CONTAINER_INSPECT_FAILED');
  assert.equal(createIdleContainersPort({ backend: {}, identity: IDENTITY, readContainer: () => Promise.resolve(null) }), null);
});

void test('idle furnaces port maps collect_furnace requests to the smelt service and normalizes results', async () => {
  const calls: { args: unknown; ctx: unknown }[] = [];
  const port = createIdleFurnacesPort({
    identity: IDENTITY,
    smelt: {
      smelt: (args, ctx) => {
        calls.push({ args, ctx });
        return Promise.resolve({ ok: true, action: 'collect', collected: { iron_ingot: 3 }, pos: { x: 4, y: 65, z: 6 } });
      },
    },
  });
  assert.ok(port !== null);
  const result = await port.collect({ x: 4, y: 65, z: 6 });
  const record = result as { ok: boolean; collected: Record<string, number>; pos: { x: number; y: number; z: number } };
  assert.equal(record.ok, true);
  assert.deepEqual(record.collected, { iron_ingot: 3 });
  assert.deepEqual(record.pos, { x: 4, y: 65, z: 6 });
  assert.deepEqual(calls[0]?.args, { action: 'collect', x: 4, y: 65, z: 6 });

  const failing = createIdleFurnacesPort({
    identity: IDENTITY,
    smelt: { smelt: () => Promise.resolve({ ok: false, reason: 'NO_FURNACE' }) },
  });
  assert.ok(failing !== null);
  const failed = await failing.collect({ x: 1, y: 64, z: 1 });
  assert.deepEqual(failed, { ok: false, reason: 'NO_FURNACE' });
  const throwing = createIdleFurnacesPort({
    identity: IDENTITY,
    smelt: { smelt: () => Promise.reject(new Error('boom')) },
  });
  assert.ok(throwing !== null);
  const thrown = await throwing.collect({ x: 1, y: 64, z: 1 });
  assert.equal((thrown as { ok: boolean }).ok, false);
  assert.equal((thrown as { reason: string }).reason, 'FURNACE_COLLECT_FAILED');
  assert.equal(createIdleFurnacesPort({ identity: IDENTITY, smelt: null }), null);
});

void test('idle scripts port runs sandbox code and declarative steps with allowlist/budget and cancellation', async () => {
  const calls: { readonly source: string; readonly maxSteps: number | undefined; readonly timeoutMs: number | undefined; readonly signal: AbortSignal | undefined }[] = [];
  const port = createIdleScriptsPort({
    identity: IDENTITY,
    allowedTools: ['mc_observe', 'mc_wait'],
    sandbox: {
      run: (input) => {
        calls.push({ source: input.source, maxSteps: input.maxSteps, timeoutMs: input.timeoutMs, signal: input.ctx.signal });
        if (input.source.includes('throw')) return Promise.resolve({ ok: false, error: { code: 'SCRIPT_BAD', message: 'boom' } });
        return Promise.resolve({ ok: true, value: { done: true }, stats: { calls: 1, durationMs: 2 } });
      },
    },
    invoker: {
      invoke: (toolName, args) => {
        assert.equal(toolName, 'mc_observe');
        assert.deepEqual(args, { action: 'state' });
        return Promise.resolve({ ok: true });
      },
    },
  });
  assert.ok(port !== null);
  assert.ok(port.runScript !== undefined);
  const okResult = await port.runScript({ code: 'return 1', params: {}, timeoutMs: 3000, maxCalls: 5 });
  assert.deepEqual(okResult, { ok: true, value: { done: true }, stats: { calls: 1, durationMs: 2 } });
  const firstCall = calls[0];
  assert.ok(firstCall);
  assert.equal(firstCall.timeoutMs, 3000);
  assert.equal(firstCall.maxSteps, 5);
  assert.ok(firstCall.signal instanceof AbortSignal);
  const failed = await port.runScript({ code: 'throw', params: {}, timeoutMs: 1000, maxCalls: 2 });
  assert.deepEqual(failed, { ok: false, reason: 'SCRIPT_BAD', error: 'boom' });

  const steps = await port.runSteps?.({
    steps: [{ tool: 'mc_observe', args: { action: 'state' } }],
    timeoutMs: 2000,
  });
  const stepsRecord = steps as { ok: boolean; result: unknown };
  assert.equal(stepsRecord.ok, true);
  assert.deepEqual(stepsRecord.result, { ok: true });

  // Cancel aborts an in-flight script's ActionContext signal.
  let seenSignal: AbortSignal | undefined;
  const cancellable = createIdleScriptsPort({
    identity: IDENTITY,
    allowedTools: ['mc_observe'],
    sandbox: {
      run: (input) => {
        seenSignal = input.ctx.signal;
        return new Promise((resolve) => {
          input.ctx.signal?.addEventListener('abort', () => { resolve({ ok: false, error: { code: 'PRESET_CANCELLED', message: 'cancelled' } }); });
        });
      },
    },
    invoker: { invoke: () => Promise.resolve(null) },
  });
  assert.ok(cancellable !== null);
  const pending = cancellable.runScript?.({ code: 'await new Promise(() => {})', params: {}, timeoutMs: 5000, maxCalls: 1 });
  await cancellable.cancelActive?.('idle stopped');
  const cancelled = await pending;
  assert.equal(seenSignal?.aborted, true);
  assert.equal((cancelled as { ok: boolean }).ok, false);

  assert.equal(createIdleScriptsPort({ identity: IDENTITY, allowedTools: [], sandbox: { run: () => Promise.resolve({ ok: true }) }, invoker: { invoke: () => Promise.resolve(null) } })?.runScript !== undefined, true);
  const noTools = createIdleScriptsPort({ identity: IDENTITY, allowedTools: [], sandbox: { run: () => Promise.resolve({ ok: true }) }, invoker: { invoke: () => Promise.resolve(null) } });
  const rejected = await noTools?.runScript?.({ code: 'return 1', params: {}, timeoutMs: 1000, maxCalls: 1 });
  assert.equal((rejected as { ok: boolean }).ok, false);
  assert.equal((rejected as { reason: string }).reason, 'UNSUPPORTED_SCRIPT_SANDBOX');
});

void test('idle rest port walks to a bed, uses it and only reports success when sleeping is confirmed', async () => {
  const interacts: unknown[] = [];
  const gotos: unknown[] = [];
  const raw = {
    findBlocks: (): unknown => ({ blocks: [{ x: 5, y: 64, z: 6, name: 'red_bed' }] }),
    interact: (args: unknown): unknown => { interacts.push(args); return Promise.resolve({ ok: true }); },
    state: (): unknown => Promise.resolve({ sleeping: true }),
  };
  const port = createIdleRestPort({
    backend: raw,
    identity: IDENTITY,
    wait: () => Promise.resolve(),
    navigation: { goto: (args: GotoArgs): unknown => { gotos.push(args); return Promise.resolve({ ok: true }); } },
  });
  assert.ok(port !== null);
  const result = await port.sleep({ radius: 12 });
  assert.deepEqual(result, { ok: true, bed: { x: 5, y: 64, z: 6 } });
  assert.equal(gotos.length, 1);
  assert.deepEqual(interacts, [{ action: 'use_block', x: 5, y: 64, z: 6 }]);

  const awake = createIdleRestPort({
    backend: { findBlocks: () => ({ blocks: [{ x: 5, y: 64, z: 6 }] }), interact: () => ({ ok: true }), state: () => ({ sleeping: false }) },
    identity: IDENTITY,
    wait: () => Promise.resolve(),
  });
  assert.ok(awake !== null);
  const awakeResult = await awake.sleep({ radius: 8 });
  assert.equal((awakeResult as { ok: boolean }).ok, false);
  assert.equal((awakeResult as { reason: string }).reason, 'SLEEP_NOT_CONFIRMED');

  const noBed = createIdleRestPort({ backend: { findBlocks: () => ({ blocks: [] }) }, identity: IDENTITY, wait: () => Promise.resolve() });
  assert.ok(noBed !== null);
  const noBedResult = await noBed.sleep({ radius: 8 });
  assert.equal((noBedResult as { reason: string }).reason, 'BED_NOT_FOUND');

  const rejected = createIdleRestPort({
    backend: { findBlocks: () => ({ blocks: [{ x: 1, y: 64, z: 1 }] }), interact: () => ({ ok: false, reason: 'NOT_NIGHT' }) },
    identity: IDENTITY,
    wait: () => Promise.resolve(),
  });
  assert.ok(rejected !== null);
  const rejectedResult = await rejected.sleep({ radius: 8 });
  assert.equal((rejectedResult as { ok: boolean }).ok, false);
  assert.equal((rejectedResult as { reason: string }).reason, 'NOT_NIGHT');
  assert.equal(createIdleRestPort({ backend: {}, identity: IDENTITY }), null);
});

void test('idle mining port gathers nearby blocks through navigation and raw dig_block, reporting only verified digs', async () => {
  const digs: unknown[] = [];
  const gotos: unknown[] = [];
  const raw = {
    findBlocks: (): unknown => ({ blocks: [{ x: 10, y: 63, z: 4, name: 'oak_log' }, { pos: { x: 11, y: 63, z: 4 }, name: 'oak_log' }] }),
    interact: (args: unknown): unknown => {
      digs.push(args);
      return Promise.resolve({ ok: true, broken: true });
    },
  };
  const port = createIdleMiningPort({
    backend: raw,
    identity: IDENTITY,
    wait: () => Promise.resolve(),
    navigation: { goto: (args: GotoArgs): unknown => { gotos.push(args); return Promise.resolve({ ok: true }); } },
  });
  assert.ok(port !== null);
  const started = await port.mine({ blocks: ['oak_log'], count: 2, radius: 12, legitMine: true, timeoutMs: 5000, waitMs: 10, collect: true });
  const startedRecord = started as { ok: boolean; taskId: string; state: string; targets: number };
  assert.equal(startedRecord.ok, true);
  assert.equal(startedRecord.state, 'running');
  assert.equal(startedRecord.targets, 2);
  assert.ok(startedRecord.taskId.startsWith('idle-mine-'));
  await port.whenIdle();
  const result = port.lastResult() as { ok: boolean; mined: number; blocks: { x: number; y: number; z: number }[]; taskId: string; collectRequested: boolean };
  assert.equal(result.ok, true);
  assert.equal(result.mined, 2);
  assert.equal(result.taskId, startedRecord.taskId);
  assert.equal(result.collectRequested, true);
  assert.deepEqual(result.blocks.map((block) => [block.x, block.y, block.z]), [[10, 63, 4], [11, 63, 4]]);
  assert.equal(gotos.length, 2);
  assert.deepEqual(digs, [
    { action: 'dig_block', x: 10, y: 63, z: 4, expectedBlock: 'oak_log', timeoutMs: 5000 },
    { action: 'dig_block', x: 11, y: 63, z: 4, expectedBlock: 'oak_log', timeoutMs: 5000 },
  ]);

  const empty = createIdleMiningPort({ backend: { findBlocks: () => ({ blocks: [] }), interact: () => ({ ok: true }) }, identity: IDENTITY });
  assert.ok(empty !== null);
  const none = await empty.mine({ blocks: ['oak_log'], count: 1, radius: 8, legitMine: true, timeoutMs: 1000, waitMs: 0, collect: true });
  assert.equal((none as { ok: boolean }).ok, false);
  assert.equal((none as { reason: string }).reason, 'NO_BLOCKS_FOUND');

  const failedDig = createIdleMiningPort({
    backend: { findBlocks: () => ({ blocks: [{ x: 1, y: 64, z: 1, name: 'stone' }] }), interact: () => ({ ok: false, reason: 'OUT_OF_REACH' }) },
    identity: IDENTITY,
    wait: () => Promise.resolve(),
  });
  assert.ok(failedDig !== null);
  await failedDig.mine({ blocks: ['stone'], count: 1, radius: 8, legitMine: true, timeoutMs: 1000, waitMs: 0, collect: false });
  await failedDig.whenIdle();
  const failed = failedDig.lastResult() as { ok: boolean; mined: number; reason: string };
  assert.equal(failed.ok, false);
  assert.equal(failed.mined, 0);
  assert.equal(failed.reason, 'OUT_OF_REACH');
  assert.equal(createIdleMiningPort({ backend: { findBlocks: () => ({}) }, identity: IDENTITY }), null);
});

const clock: ClockPort = {
  nowMs: (): number => Date.parse('2026-01-01T00:00:00.000Z'),
  nowIso: (): string => '2026-01-01T00:00:00.000Z',
};

const ids: IdPort = {
  uuid: (): string => 'idle-test-id',
};

function silentLogger(): LoggerPort {
  return { debug: (): void => undefined, info: (): void => undefined, warn: (): void => undefined, error: (): void => undefined };
}

interface ScheduledTask {
  readonly delayMs: number;
  readonly callback: () => void;
  readonly repeat: boolean;
  cancelled: boolean;
}

function createManualScheduler(): {
  readonly scheduler: IdleRuntimeTimerScheduler;
  readonly tasks: ScheduledTask[];
  fire(index: number): void;
} {
  const tasks: ScheduledTask[] = [];
  return {
    tasks,
    scheduler: {
      schedule(delayMs: number, callback: () => void): () => void {
        const entry: ScheduledTask = { delayMs, callback, repeat: false, cancelled: false };
        tasks.push(entry);
        return (): void => {
          entry.cancelled = true;
        };
      },
      every(delayMs: number, callback: () => void): () => void {
        const entry: ScheduledTask = { delayMs, callback, repeat: true, cancelled: false };
        tasks.push(entry);
        return (): void => {
          entry.cancelled = true;
        };
      },
    },
    fire(index: number): void {
      const entry = tasks[index];
      assert.ok(entry !== undefined, `expected task ${index}`);
      if (!entry.repeat) entry.cancelled = true;
      entry.callback();
    },
  };
}

function createFakeNavigation(): {
  readonly service: IdleNavigationServiceLike;
  readonly gotoCalls: GotoArgs[];
  readonly stopCalls: { readonly taskId?: string; readonly reason?: string }[];
  running: boolean;
  taskId: string | null;
} {
  const state = {
    running: false,
    taskId: null as string | null,
    gotoCalls: [] as GotoArgs[],
    stopCalls: [] as { readonly taskId?: string; readonly reason?: string }[],
    service: null as unknown as IdleNavigationServiceLike,
  };
  state.service = {
    goto: (args: GotoArgs): unknown => {
      state.gotoCalls.push(args);
      state.running = true;
      state.taskId = 'nav-task-1';
      return Promise.resolve({ ok: true, taskId: 'nav-task-1', state: 'running', running: true });
    },
    status: (): unknown => {
      if (!state.running) return { ok: true, action: 'status', state: 'idle', running: false, taskId: null, activeTaskId: null, tasks: [] };
      return { ok: true, action: 'goto', state: 'running', running: true, taskId: state.taskId, activeTaskId: state.taskId, tasks: [] };
    },
    stop: (taskId?: string, cancelReason?: string): unknown => {
      state.stopCalls.push({
        ...(taskId !== undefined ? { taskId } : {}),
        ...(cancelReason !== undefined ? { reason: cancelReason } : {}),
      });
      state.running = false;
      state.taskId = null;
      return Promise.resolve({ ok: true, action: 'stop', stopped: true, state: 'cancelled' });
    },
  };
  return state;
}

function rawState(): Record<string, unknown> {
  return {
    connected: true,
    inWorld: true,
    dead: false,
    username: 'Bot',
    position: { x: 0.5, y: 64, z: 0.5 },
    blockPosition: { x: 0, y: 64, z: 0 },
    health: 20,
    food: 20,
    oxygen: 20,
    dimension: 'overworld',
    gameMode: 'survival',
    time: { isDay: true },
    weather: { isRaining: false, thunderState: 0 },
    players: ['Owner'],
  };
}

function createFakeRaw(): {
  readonly backend: Record<string, unknown>;
  readonly looks: Record<string, unknown>[];
  readonly calls: string[];
  readonly flags: { stateThrows: boolean };
} {
  const looks: Record<string, unknown>[] = [];
  const calls: string[] = [];
  const flags = { stateThrows: false };
  const backend: Record<string, unknown> = {
    state(): unknown {
      calls.push('state');
      if (flags.stateThrows) throw new Error('backend state down');
      return rawState();
    },
    inventory(): unknown {
      calls.push('inventory');
      return { ok: true, items: [], counts: {}, armor: [], emptySlots: 30 };
    },
    observe(): unknown {
      calls.push('observe');
      return { ok: true, state: rawState(), nearbyEntities: { entities: [] } };
    },
    look(args: Record<string, unknown>): unknown {
      calls.push('look');
      looks.push(args);
      return { ok: true, yaw: args['yaw'] ?? null, pitch: args['pitch'] ?? null };
    },
    findBlocks(): unknown {
      calls.push('findBlocks');
      return { ok: true, blocks: [] };
    },
    blocksAt(): unknown {
      calls.push('blocksAt');
      return { ok: true, blocks: [] };
    },
    equip(): unknown {
      calls.push('equip');
      return { ok: true };
    },
    screen(): unknown {
      calls.push('screen');
      return { open: false };
    },
    status(): unknown {
      return { ok: true, connected: true, backend: 'fake-idle' };
    },
  };
  return { backend, looks, calls, flags };
}

async function waitFor(predicate: () => boolean, attempts = 40): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  assert.ok(predicate(), 'condition was not reached in time');
}

/* -------------------------------------------------------------------------- */
/* Idle runtime adapter                                                       */
/* -------------------------------------------------------------------------- */

void test('idle runtime starts a preset, ticks through the scheduler, lists catalogs and cleans up timers', async () => {
  const raw = createFakeRaw();
  const navigation = createFakeNavigation();
  const sched = createManualScheduler();
  const services = createIdleRuntimeServices({
    backend: raw.backend,
    navigation: navigation.service,
    clock,
    ids,
    identity: IDENTITY,
    logger: silentLogger(),
    scheduler: sched.scheduler,
    preset: 'statue_safe',
    random: () => 0.5,
  });

  assert.equal(services.isRunning(), false);
  assert.equal(await services.start(), true);
  assert.equal(services.isRunning(), true);
  assert.equal(services.snapshot().preset, 'statue_safe');
  assert.equal(sched.tasks.length, 1);
  assert.equal(sched.tasks[0]?.delayMs, 3500);

  // Fire the controller's scheduled tick; `statue_safe` falls through to look_around.
  sched.fire(0);
  await waitFor(() => raw.looks.length >= 1);
  await waitFor(() => sched.tasks.length >= 2);
  assert.equal(raw.looks[0]?.['yaw'] !== undefined || raw.looks[0]?.['pitch'] !== undefined, true);
  assert.ok(services.snapshot().ticks >= 1);

  // Catalogs/summary remain available through the controller.
  const presets = services.controller.listPresets();
  assert.ok(presets.some((preset) => preset.id === 'survival_chill'));
  assert.ok(presets.some((preset) => preset.id === 'statue_safe'));
  assert.ok(services.controller.listBehaviors().length > 0);
  const summary = services.controller.summary();
  assert.equal(summary.enabled, true);
  assert.equal(summary.preset, 'statue_safe');
  assert.equal(services.snapshot().summary.preset, 'statue_safe');

  // start() is idempotent while running (no extra timer).
  const timersBefore = sched.tasks.length;
  assert.equal(await services.start(), true);
  assert.equal(sched.tasks.length, timersBefore);

  await services.stop();
  assert.equal(services.isRunning(), false);
  assert.equal(sched.tasks.every((task) => task.cancelled), true);
  await services.stop();

  // The runtime is reusable after stop() until dispose() is called.
  assert.equal(await services.start(), true);
  assert.equal(sched.tasks.filter((task) => !task.cancelled).length, 1);
  assert.equal(services.snapshot().activeTimers, 1);
  await services.dispose();
  await services.dispose();
  assert.equal(services.isDisposed(), true);
  assert.equal(services.isRunning(), false);
  assert.equal(sched.tasks.every((task) => task.cancelled), true);
  assert.equal(await services.start(), false);
  assert.equal(services.snapshot().disposed, true);
});

void test('idle runtime adapts navigation to background goto, tracks the idle task and stops it on shutdown', async () => {
  const raw = createFakeRaw();
  const navigation = createFakeNavigation();
  const sched = createManualScheduler();
  const services = createIdleRuntimeServices({
    backend: raw.backend,
    navigation: navigation.service,
    clock,
    ids,
    identity: IDENTITY,
    logger: silentLogger(),
    scheduler: sched.scheduler,
    preset: 'explorer',
    random: () => 0,
  });

  assert.equal(await services.start(), true);
  // explorer's first ambient behavior with random()=0 is explore -> navigation.goto.
  await services.controller.tick();
  assert.ok(navigation.gotoCalls.length >= 1, 'expected explore to call navigation.goto');
  const firstGoto = navigation.gotoCalls[0];
  assert.ok(firstGoto !== undefined);
  assert.equal(firstGoto.background, true);
  assert.equal(firstGoto.target.kind, 'position');
  assert.equal(firstGoto.target.y, 64);
  assert.equal(firstGoto.allowBreak, false);
  assert.equal(firstGoto.allowPlace, false);
  assert.equal(services.snapshot().summary.activeIdleTaskId, 'nav-task-1');

  await services.stop();
  assert.ok(navigation.stopCalls.length >= 1, 'expected the active idle navigation task to be stopped');
  assert.equal(navigation.stopCalls[0]?.taskId, 'nav-task-1');
  await services.dispose();
});

void test('idle runtime isolates raw state errors and keeps the controller alive', async () => {
  const raw = createFakeRaw();
  raw.flags.stateThrows = true;
  const sched = createManualScheduler();
  const services = createIdleRuntimeServices({
    backend: raw.backend,
    clock,
    ids,
    identity: IDENTITY,
    logger: silentLogger(),
    scheduler: sched.scheduler,
    preset: 'statue_safe',
  });

  assert.equal(await services.start(), true);
  await services.controller.tick();
  assert.equal(services.isRunning(), true);
  assert.ok(services.snapshot().stateErrors >= 1);
  assert.equal(services.snapshot().errors, 0);
  assert.equal(services.snapshot().disposed, false);

  // Firing the scheduled callback also survives the throwing backend.
  sched.fire(0);
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(services.isRunning(), true);
  await services.dispose();
});

/* -------------------------------------------------------------------------- */
/* SessionRuntime integration                                                 */
/* -------------------------------------------------------------------------- */

function createFakePlatform(): PlatformPorts {
  return {
    clock,
    ids,
    hashes: { sha1Hex: (): string => '0000000000000000000000000000000000000000' },
    files: {
      exists: (): boolean => false,
      readText: (): string => '',
      writeText: (): void => undefined,
      rename: (): void => undefined,
      ensureDir: (): void => undefined,
      dirname: (): string => '.',
      join: (...parts: string[]): string => parts.join('/'),
    },
    env: { get: (): string | undefined => undefined },
    http: {
      fetch: (): Promise<never> => Promise.reject(new Error('http unused in idle wiring test')),
    },
    createAsyncContext: <TStore>() => ({
      getStore: (): TStore | undefined => undefined,
      run: <TResult>(_store: TStore, fn: () => TResult): TResult => fn(),
    }),
  };
}

void test('createSessionRuntime mounts the idle runtime by default and disposes it with the session', async () => {
  const raw = createFakeRaw();
  const sched = createManualScheduler();
  const runtime = await createSessionRuntime({
    core: { platform: createFakePlatform() },
    backend: raw.backend,
    identity: IDENTITY,
    logger: silentLogger(),
    passive: { enabled: false },
    reflex: false,
    idle: { preset: 'statue_safe', scheduler: sched.scheduler },
  });
  try {
    assert.ok(runtime.idleRuntime !== null);
    assert.ok(runtime.idleController !== null);
    assert.equal(runtime.idleController, runtime.idleRuntime.controller);
    assert.equal(runtime.services.idle, runtime.idleRuntime);
    assert.equal(runtime.idleRuntime.isRunning(), false, 'idle starts only when SessionRuntime.start() is called');

    runtime.start();
    await waitFor(() => runtime.idleRuntime?.isRunning() === true);
    assert.equal(runtime.idleRuntime.snapshot().preset, 'statue_safe');
    assert.equal(sched.tasks.length, 1);

    // Fire the first scheduled idle tick and confirm the action path runs.
    sched.fire(0);
    await waitFor(() => raw.looks.length >= 1);

    await runtime.stop();
    assert.equal(runtime.idleRuntime.isRunning(), false);
    assert.equal(sched.tasks.every((task) => task.cancelled), true);
  } finally {
    await runtime.dispose();
  }
  assert.equal(runtime.idleRuntime.isDisposed(), true);
  await runtime.dispose();
});

void test('createSessionRuntime respects idle:false / idle:{enabled:false} and skips idle without a backend', async () => {
  const platform = createFakePlatform();
  const raw = createFakeRaw();
  const disabled = await createSessionRuntime({
    core: { platform },
    backend: raw.backend,
    identity: IDENTITY,
    logger: silentLogger(),
    passive: { enabled: false },
    reflex: false,
    idle: false,
  });
  try {
    assert.equal(disabled.idleRuntime, null);
    assert.equal(disabled.idleController, null);
    assert.equal(disabled.services.idle, null);
    // start()/stop() still work with idle disabled.
    disabled.start();
    await disabled.stop();
  } finally {
    await disabled.dispose();
  }

  const disabledByFlag = await createSessionRuntime({
    core: { platform },
    backend: raw.backend,
    identity: IDENTITY,
    logger: silentLogger(),
    passive: { enabled: false },
    reflex: false,
    idle: { enabled: false },
  });
  try {
    assert.equal(disabledByFlag.idleRuntime, null);
    assert.equal(disabledByFlag.services.idle, null);
  } finally {
    await disabledByFlag.dispose();
  }

  const headless = await createSessionRuntime({
    core: { platform },
    identity: IDENTITY,
    logger: silentLogger(),
    passive: { enabled: false },
    reflex: false,
  });
  try {
    assert.equal(headless.backend, null);
    assert.equal(headless.idleRuntime, null);
    assert.equal(headless.idleController, null);
    assert.equal(headless.services.idle, null);
  } finally {
    await headless.dispose();
  }
});
