import test from 'node:test';
import assert from 'node:assert/strict';
import { ActionQueue } from '../../src/legacy/core/skills/queue.js';
import { runSequence, runScript } from '../../src/legacy/core/skills/pipeline.js';
import { runtimeFor } from '../../src/legacy/core/task-runtime.js';
import { GoalManager } from '../../src/legacy/core/goal-manager.js';
import { McAgent } from '../../src/legacy/core/agent.js';
import { dispatchAssistant } from '../../src/legacy/core/assistant.js';
import { parseGoal } from '../../src/legacy/core/goal-input.js';
import { setImmediate as tick } from 'node:timers/promises';

function fixture(dispatch) {
  const agent = {
    dispatch, session: { host: 'local' }, _requireCapability: () => ({ stop: async () => ({ ok: true }) }),
  };
  agent.queue = new ActionQueue(agent);
  agent.goals = new GoalManager(agent, null);
  agent.goals._write = () => {};
  return agent;
}

test('foreground and background steps wait for terminal navigation receipts', async () => {
  for (const background of [false, true]) {
    const done = Promise.withResolvers();
    const calls = [];
    const agent = fixture(async (tool) => {
      calls.push(tool);
      return tool === 'goto' ? { ok: true, taskId: 'nav', state: 'running' } : { ok: true };
    });
    agent.backend = { nav: { store: { find: () => ({}), waitFor: () => done.promise } } };
    const pending = runSequence(agent, { background, steps: [{ tool: 'goto', args: { waitMs: 0 } }, { tool: 'interact' }] });
    await tick();
    assert.equal(calls.includes('interact'), false);
    done.resolve({ state: 'failed', error: { message: 'no path' } });
    const r = await pending;
    if (background) await agent.queue._loopPromise;
    assert.equal(calls.includes('interact'), false);
    assert.equal(background ? agent.queue._state() : r.ok, background ? 'failed' : false);
  }
});

test('nested plans finish and verify before siblings without queue self-wait', async () => {
  const calls = [];
  const agent = fixture(async tool => {
    if (tool !== 'state') calls.push(tool);
    if (tool === 'obtain') return agent.queue.handle({ action: 'enqueue', waitMs: 10000, steps: [{ tool: 'mine' }] },
      { verify: () => { calls.push('verify'); }, onDrop() {} });
    return { ok: true };
  });
  const result = await agent.queue.handle({ action: 'enqueue', steps: [{ tool: 'obtain' }, { tool: 'craft' }], waitMs: 500 });
  assert.equal(result.state, 'completed');
  assert.deepEqual(calls, ['obtain', 'mine', 'verify', 'craft']);
});

test('stop all invalidates pending steps and concurrent scripts, scoped stop leaves them alone', async () => {
  const gate = Promise.withResolvers();
  const calls = [];
  const agent = fixture(async t => {
    if (t === 'wait') await gate.promise;
    calls.push(t);
    return { ok: true };
  });
  const scripts = [1,2].map(() => runScript(agent, { code: 'await mc.call("wait"); await mc.interact()' }));
  await agent.queue.handle({ action: 'enqueue', steps: [{ tool: 'wait' }, { tool: 'interact' }] });
  await tick();
  await McAgent.prototype._dispatchInner.call(agent, 'stop', { taskId: 'old' });
  assert.equal(runtimeFor(agent).scripts.size, 2);
  await McAgent.prototype._dispatchInner.call(agent, 'stop', {});
  gate.resolve();
  await agent.queue._loopPromise;
  for (const result of await Promise.all(scripts)) assert.equal(result.error.code, 'CANCELLED');
  assert.equal(calls.includes('interact'), false);
  assert.equal(agent.queue._state(), 'cancelled');
});

test('queue safety defaults reset at each new job and status cannot change the policy', async () => {
  const agent = fixture(async () => ({ health: 9 }));
  const args = { action: 'enqueue', steps: [{ tool: 'interact' }], waitMs: 250 };
  assert.equal((await agent.queue.handle({ ...args, stopOnDanger: false })).state, 'completed');
  assert.equal((await agent.queue.handle(args)).state, 'paused');
  await agent.queue.handle({ action: 'status', stopOnDanger: false });
  assert.equal(agent.queue.stopOnDanger, true);
  await agent.queue.handle({ action: 'cancel' });
});

test('resume continues the existing goal and queue, no second obtain call', async () => {
  const gate = Promise.withResolvers();
  let starts = 0;
  const agent = fixture(async tool => {
    if (tool === 'obtain') {
      starts++;
      return agent.queue.handle({ action: 'enqueue', steps: [{ tool: 'wait' }] });
    }
    if (tool === 'wait') await gate.promise;
    return { ok: true };
  });
  const goal = await agent.goals.start({ item: 'torch' });
  await tick();
  await agent.goals.handle({ action: 'pause' });
  assert.equal(agent.queue.paused, true);
  await agent.goals.handle({ action: 'resume' });
  assert.equal(agent.queue.paused, false);
  assert.equal(starts, 1);
  gate.resolve();
  await agent.goals.runs.get(goal.id);
  assert.equal(agent.goals._find(goal.id).state, 'completed');
});

test('failure survives both envelopes and intent overrides inferred item defaults', async () => {
  assert.deepEqual(parseGoal({ goal: 'craft 4 torch', item: 'torch' }).params, { item: 'torch', count: 4 });
  assert.equal(parseGoal({ objective: '合成4 torch', item: 'torch' }).kind, 'craft');
  const agent = fixture(async (tool, a) => {
    assert.equal(tool, 'craft');
    assert.equal(a.item, 'torch');
    throw Error('missing materials');
  });
  const result = await dispatchAssistant(agent, { command: 'task', args: { action: 'start', goal: 'craft 4 torch', waitMs: 100 } });
  assert.equal(result.ok, false);
  assert.equal(result.result.accepted, true);
  assert.equal(result.result.state, 'failed');
  assert.equal(result.result.blocker, 'missing materials');
});

test('conflicting actions serialize, independent resources can proceed', async () => {
  const runtime = runtimeFor({});
  const gate = Promise.withResolvers();
  const calls = [];
  const first = runtime.action('click', {}, true, () => gate.promise);
  const second = runtime.action('inventory', {}, true, () => calls.push('inventory'));
  await runtime.action('look', {}, true, () => calls.push('look'));
  assert.deepEqual(calls, ['look']);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(calls, ['look', 'inventory']);
});

test('cancelling a goal detaches only its steps from a shared queue', async () => {
  const gate = Promise.withResolvers();
  const calls = [];
  const agent = fixture(async (tool, args) => {
    if (tool === 'obtain') return agent.queue.handle({ action: 'enqueue', steps: [
      { tool: 'wait', args: { item: args.item } }, { tool: 'craft', args: { item: args.item } },
    ] });
    if (tool === 'wait' && args.item === 'first') await gate.promise;
    if (tool === 'craft') calls.push(args.item);
    return { ok: true };
  });
  const first = await agent.goals.start({ item: 'first' });
  await tick();
  const second = await agent.goals.start({ item: 'second', replace: false });
  await tick();
  const cancel = agent.goals.handle({ action: 'cancel', id: first.id });
  await tick();
  gate.resolve();
  await cancel;
  await agent.goals.runs.get(second.id);
  assert.deepEqual(calls, ['second']);
  assert.equal(agent.goals._find(first.id).state, 'cancelled');
  assert.equal(agent.goals._find(second.id).state, 'completed');
});

test('background navigation cancellation releases locks and cannot resume after global stop', async () => {
  const { NavigationTasks } = await import('../../src/legacy/core/navigation-tasks.js');
  const agent = fixture(async () => ({}));
  const runtime = runtimeFor(agent);
  const backend = agent.backend = { taskRuntime: runtime };
  const store = new NavigationTasks(backend);
  backend.nav = { store };
  const gate = Promise.withResolvers();
  const result = await runtime.action('goto', {}, true, () =>
    store.run('goto', { waitMs: 0 }, async () => { await gate.promise; return { ok: true }; }));
  let stale = false;
  const pending = runtime.action('inventory', {}, true, () => { stale = true; });
  runtime.stop('halt');
  await assert.rejects(pending, { code: 'CANCELLED' });
  gate.resolve();
  await tick();
  assert.equal(store.find(result.taskId).state, 'cancelled');
  assert.equal(stale, false);
  assert.equal(runtime.held.size, 0);
});

test('Lua works through assistant, JS and sequence and supports result interpolation', async () => {
  const agent = fixture(async (tool, args) => ({ ok: true, tool, result: args.action || args.item }));
  const a = await dispatchAssistant(agent, { command: 'task', args: { action: 'lua', subAction: 'discover' } });
  assert.equal(a.result.tool, 'lua');
  assert.equal(a.result.result, 'discover');
  assert.equal((await runScript(agent, { code: 'return (await mc.lua({action:"search"})).result' })).result, 'search');
  const r = await runSequence(agent, { steps: [
    { tool: 'lua', id: 'l', args: { action: 'run' } }, { tool: 'inventory', args: { item: '$steps.l.result' } },
  ] });
  assert.equal(r.results[1].result.result, 'run');
});

test('danger guards distinguish environmental harm from a minor hit, continue produces partial results', async () => {
  const agent = fixture(async t => t === 'state' ? { health: 19, inLava: true } : { ok: false });
  const unsafe = await runSequence(agent, { steps: [{ tool: 'mine' }] });
  assert.equal(unsafe.failedStep.error.reason, 'DANGER_LAVA');
  agent.dispatch = async t => t === 'state' ? { health: 19, damage: 1 } : { ok: false };
  const steps = [{ tool: 'mine', onError: 'continue' }, { tool: 'state' }];
  for (const options of [{}, { waitMs: 1000 }]) {
    const result = await runSequence(agent, { ...options, steps });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'partial');
  }
});
