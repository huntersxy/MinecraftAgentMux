import test from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';

import { NavTaskStore } from '../../src/legacy/core/nav-store.js';
import { MineflayerBackend } from '../../src/legacy/backends/mineflayer.js';
import { MineflayerNavigator } from '../../src/legacy/backends/mineflayer-nav.js';
import { ActionQueue } from '../../src/legacy/core/skills/queue.js';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

test('NavTaskStore.finish publishes one compact lifecycle event for background tasks only', () => {
  const backend = new MineflayerBackend({ config: { navigation: {} }, logger: quietLogger });
  const emitted = [];
  backend.on('gameEvent', (event) => emitted.push(event));
  const store = new NavTaskStore({ onFinish: (task) => backend._emitTaskLifecycle(task) });

  const mine = store.create({ type: 'mine', args: { waitMs: 0, block: 'coal_ore' } });
  store.finish(mine, 'completed', {
    result: { ok: true, requested: 1, mined: 1, remaining: 0, collected: { coal: 1 }, message: 'done' },
  });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].type, 'task_completed');
  assert.equal(emitted[0].data.taskId, mine.taskId);
  assert.equal(emitted[0].data.taskType, 'mine');
  assert.equal(emitted[0].data.result.mined, 1);
  assert.deepEqual(emitted[0].data.result.collected, { coal: 1 });
  assert.ok(Number.isFinite(emitted[0].data.elapsedMs));

  // A synchronous (waitMs > 0) call returns its result directly and must not
  // generate a redundant background wakeup.
  const syncGoto = store.create({ type: 'goto', args: { waitMs: 5000, x: 1, y: 64, z: 1 } });
  store.finish(syncGoto, 'completed', { result: { ok: true, arrived: true } });
  assert.equal(emitted.length, 1);

  const failed = store.create({ type: 'mine', args: { waitMs: 0, block: 'coal_ore' } });
  store.finish(failed, 'failed', {
    error: { code: 'ACTION_FAILED', details: { reason: 'NO_SAFE_ROUTE' }, message: 'No safe route to the ore' },
  });
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].type, 'task_failed');
  assert.equal(emitted[1].data.error.code, 'ACTION_FAILED');
  assert.equal(emitted[1].data.error.reason, 'NO_SAFE_ROUTE');
  assert.match(emitted[1].data.error.message, /No safe route/);

  const cancelled = store.create({ type: 'goto', args: { waitMs: 0, x: 1, y: 64, z: 1 } });
  store.finish(cancelled, 'cancelled', { error: { code: 'CANCELLED', message: 'Stopped' } });
  assert.equal(emitted.length, 3);
  assert.equal(emitted[2].type, 'task_cancelled');

  // A throwing listener must never break task settlement or callers waiting on the snapshot.
  let called = 0;
  const resilient = new NavTaskStore({
    onFinish() {
      called += 1;
      throw new Error('listener exploded');
    },
  });
  const task = resilient.create({ type: 'goto', args: { waitMs: 0 } });
  assert.doesNotThrow(() => resilient.finish(task, 'completed', { result: { ok: true } }));
  assert.equal(called, 1);
  assert.equal(resilient.find(task.taskId).state, 'completed');
});

test('MineflayerNavigator forwards its task lifecycle through the backend gameEvent channel', () => {
  const backend = new MineflayerBackend({ config: { navigation: {} }, logger: quietLogger });
  const emitted = [];
  backend.on('gameEvent', (event) => emitted.push(event));
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    game: { dimension: 'overworld' },
    loadPlugin: () => {},
    on: () => {},
  };
  const nav = new MineflayerNavigator({
    bot,
    logger: quietLogger,
    config: {},
    onTaskFinished: (task) => backend._emitTaskLifecycle(task),
  });
  const task = nav.store.create({ type: 'mine', args: { waitMs: 0, block: 'coal_ore' } });
  nav.store.finish(task, 'completed', { result: { ok: true, mined: 3, collected: { coal: 3 } } });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].type, 'task_completed');
  assert.equal(emitted[0].data.taskId, task.taskId);
  assert.equal(emitted[0].data.result.mined, 3);
  nav.dispose?.();
});

test('ActionQueue makes navigation steps await completion instead of inheriting waitMs: 0', async () => {
  const calls = [];
  const events = [];
  const agent = {
    events: { emitEvent: (type, data) => events.push({ type, data }) },
    dispatch: async (tool, args) => {
      calls.push({ tool, args });
      return tool === 'mine' ? { ok: true, mined: 1 } : { ok: true };
    },
  };
  const queue = new ActionQueue(agent);
  const result = await queue.handle({
    action: 'enqueue',
    waitMs: 3000,
    steps: [
      { id: 'dig', tool: 'mine', args: { block: 'coal_ore', waitMs: 0, timeoutMs: 4500 } },
      { id: 'after', tool: 'state', args: {} },
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.running, false);
  // ActionQueue issues read-only state safety checks around steps; the mine
  // step must complete before the step after it starts.
  const mineCalls = calls.filter((c) => c.tool === 'mine');
  assert.equal(mineCalls.length, 1);
  assert.equal(mineCalls[0].args.waitMs, 4500);
  assert.equal(mineCalls[0].args.block, 'coal_ore');
  assert.equal(calls.at(-1).tool, 'state');
  assert.ok(calls.indexOf(mineCalls[0]) < calls.length - 1);
  assert.equal(events.filter((e) => e.type === 'queue_idle').length, 1);
});
