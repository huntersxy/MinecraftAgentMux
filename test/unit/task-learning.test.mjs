import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McAgent } from '../../src/legacy/core/agent.js';
import { loadConfig } from '../../src/legacy/config.js';
import { MemoryHub } from '../../src/legacy/core/memory/hub.js';
import { scopeFromAgent } from '../../src/legacy/core/memory/scope.js';
import { UnifiedNavigator } from '../../src/legacy/core/unified-navigator.js';
import { planAccessRoute } from '../../src/legacy/core/route-planner.js';
import { validateToolArgs } from '../../src/legacy/tools/registry.js';

function temp(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-learn-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t) {
  const dir = temp(t);
  const config = loadConfig({ runDir: dir, serversConfigFile: path.join(dir, 'unused.json'), memory: { embedding: { mode: 'local' } } });
  const agent = new McAgent({ config });
  const stock = { oak_planks: 24 };
  const backend = {
    name: 'mineflayer', connected: true, inWorld: true, worldIdentity: { id: 'A' },
    capabilities: () => ({ state: true, mine: true }),
    state: () => ({ connected: true, inWorld: true, position: { x: 1, y: 64, z: 2 }, health: 20 }),
    inventory: async () => ({ counts: { ...stock }, emptySlots: 12 }),
    craftAtMenu: async ({ item, count }) => {
      stock[item] = (stock[item] || 0) + 4 * count;
      return { ok: true, craftOperations: count };
    },
  };
  agent.session = { host: 'test', port: 25565 };
  agent.backend = backend;
  backend.nav = new UnifiedNavigator({ backend, config });
  backend.mine = (args) => backend.nav.mine(args);
  backend.path = (args) => backend.nav.status(args);
  agent.idle.startReflexWatcher = () => {};
  agent._bindBackendEvents(backend);
  t.after(async () => {
    agent._unbindBackendEvents();
    await backend.nav.dispose();
    agent.companion.shutdown();
    agent.idle.stop();
  });
  const scope = scopeFromAgent(agent);
  const context = {
    backend,
    recRes: { crafting: [{ id: 'stick', result: 'stick', resultCount: 4, requiresTable: false,
      ingredients: [{ choices: ['oak_planks'], count: 2 }] }], smelting: [] },
    nearbyWorkstations: {}, inspectedNow: [], unindexedContainers: [],
    knownContainers: [{ pos: { x: 2, y: 64, z: 3 }, block: 'barrel', counts: { stick: 20 } }],
  };
  agent.skills._gatherCraftContext = async () => ({ ...context, inv: await backend.inventory() });
  const memory = (action, args = {}) => agent.dispatch('memory', validateToolArgs('mc_memory', { action, ...args }));
  return { agent, stock, backend, scope, context, memory, hub: agent.memoryHub };
}

test('v1 history migrates once, remains queryable, and never becomes evidence of real execution', async (t) => {
  const stateDir = temp(t);
  const scope = { serverKey: 'test', dimension: 'overworld' };
  const file = path.join(stateDir, 'experience-memory.json');
  const legacy = { version: 1, entries: [{
    id: 'old', scope, task: 'get sticks', outcome: 'completed', summary: 'recent', attempts: 2,
    history: [{ at: '2026-01-01', summary: 'older' }, { at: '2026-01-02', summary: 'recent' }],
  }] };
  writeFileSync(file, JSON.stringify(legacy));
  for (let i = 0; i < 2; i++) {
    const hub = new MemoryHub({ stateDir });
    assert.equal(hub.learning.stats({ scope }).count, 0);
    assert.equal((await hub.handle({ action: 'episodes', experienceId: 'old' }, scope)).total, 2);
    assert.deepEqual(hub.experience.list({ scope }).experiences[0].history.map((a) => a.summary), ['older', 'recent']);
    assert.equal(JSON.parse(readFileSync(file)).entries[0].history, undefined);
    assert.deepEqual(JSON.parse(readFileSync(file + '.v1.bak')), legacy);
    if (!i) writeFileSync(file, JSON.stringify(legacy)); // simulate a crash between file writes
  }
});

test('actual inventory deltas teach auto craft, survive restart and never override an explicit or infeasible choice', async (t) => {
  const { agent, scope, stock, backend, memory, hub } = fixture(t);
  const craft = (args = {}) => agent.dispatch('craft', { item: 'stick', count: 2, mode: 'execute', ...args });
  agent.skills.container = async () => ({ ok: true, withdrawn: { stick: 2 } }); // stale chest, no real delta
  assert.equal((await craft({ mode: 'plan' })).recommendedOption, 'take_ready');
  await craft({ strategy: 'cancel' });
  assert.equal((await memory('episodes')).count, 0);
  for (let i = 0; i < 3; i++) {
    const stale = await craft();
    assert.equal(stale.strategy, 'take_ready');
    assert.equal(stale.ok, false);
  }
  const learned = await craft();
  assert.equal(learned.strategy, 'craft_direct');
  assert.equal(learned.strategyDecision.changed, true);
  assert.equal(learned.acquiredCount, 4);
  assert.equal((await memory('episodes', { tool: 'craft' })).episodes[0].adapted, true);
  const rows = (await memory('strategy_stats', { tool: 'craft', target: 'stick' })).strategies;
  assert.equal(rows[0].successRate, 1);
  assert.equal(rows[1].failures, 3);
  assert.equal((await memory('episodes', { experienceId: rows[1].experienceId })).count, 3);
  const pack = await memory('context_pack', { query: 'stick', domains: ['experience'] });
  assert.ok(pack.hits.some((h) => h.data.performance?.failures === 3 && h.data.lessons.length > 0));
  assert.equal((await craft({ strategy: 'take_ready' })).strategy, 'take_ready');
  assert.equal((await craft({ mode: 'plan', recipeIndex: 0 })).strategyDecision, undefined);
  const loaded = new MemoryHub({ stateDir: hub.stateDir });
  assert.equal(loaded.learning.choose(scope, 'craft', 'stick', ['take_ready', 'craft_direct']).selected, 'craft_direct');
  assert.equal(loaded.episodes.list({ scope, tool: 'craft' }).count, 5);
  backend.worldIdentity.id = 'B';
  assert.equal((await craft({ mode: 'plan' })).recommendedOption, 'take_ready');
  assert.equal((await memory('strategy_stats')).count, 0);
  backend.worldIdentity.id = 'A';
  stock.oak_planks = 0;
  assert.equal((await craft({ mode: 'plan' })).recommendedOption, 'take_ready');
});

test('partial, thrown, cancelled and unverified outcomes are distinct; authored reports cannot change scores', async (t) => {
  const { agent, memory, stock, hub, scope, context } = fixture(t);
  const craft = () => agent.skills.craft({ item: 'stick', count: 2, strategy: 'take_ready' });
  agent.skills.container = async () => { stock.stick = 1; return { withdrawn: { stick: 1 } }; };
  await craft();
  agent.skills.container = async () => { throw Object.assign(new Error('do not store this log'), { code: 'ACTION_FAILED', details: { reason: 'STUCK' } }); };
  await assert.rejects(craft(), /do not store/);
  agent.skills.container = async () => { throw Object.assign(new Error('cancel'), { code: 'CANCELLED' }); };
  await assert.rejects(craft(), /cancel/);
  assert.deepEqual((await memory('episodes')).episodes.map((r) => r.outcome), ['cancelled', 'failed', 'partial']);
  const stats = (await memory('strategy_stats')).strategies[0];
  assert.equal(stats.attempts, 2);
  assert.equal(stats.partial, 1);
  assert.equal(stats.successes, 0);
  assert.doesNotMatch(readFileSync(hub.episodes.file, 'utf8'), /do not store/);
  await memory('remember_experience', { task: 'stick', source: 'execution', summary: 'excellent', outcome: 'completed' });
  assert.deepEqual((await memory('strategy_stats')).strategies[0], stats);
  const attempt = hub.learning.begin(scope, 'craft', 'stick', 'take_ready');
  attempt.finish('completed');
  attempt.finish('failed');
  assert.equal((await memory('strategy_stats')).strategies[0].attempts, 3);
  context.nearbyWorkstations = { furnace: { x: 1, y: 64, z: 3, name: 'furnace' } };
  context.recRes.smelting = [{ inputs: ['raw_gold'], station: 'furnace' }];
  stock.raw_gold = 1;
  stock.coal = 1;
  agent.skills.smelt = async () => ({ ok: true });
  await agent.skills.craft({ item: 'gold_ingot', strategy: 'smelt' });
  assert.equal((await memory('episodes', { target: 'gold_ingot' })).episodes[0].outcome, 'unverified');
  assert.equal((await memory('strategy_stats', { target: 'gold_ingot' })).count, 0);
});

test('background obtain waits for real inventory, handles discarded batches and learns only at settlement', async (t) => {
  const { agent, memory, stock } = fixture(t);
  const gate = Promise.withResolvers();
  agent.skills.container = async () => { await gate.promise; return { ok: true }; };
  const job = await agent.skills.obtain({ item: 'stick', mode: 'execute', waitMs: 0 });
  assert.equal(job.state, 'running');
  assert.equal((await memory('episodes')).count, 0);
  gate.resolve();
  await agent.queue._loopPromise;
  assert.equal((await memory('episodes', { tool: 'obtain' })).episodes[0].reason, 'OUTPUT_SHORTFALL');
  assert.equal((await agent.queue.handle({ action: 'status' })).state, 'failed');
  for (let i = 0; i < 2; i++) {
    await agent.skills.obtain({ item: 'stick', mode: 'execute', waitMs: 1000 });
  }
  const alternative = await agent.skills.obtain({ item: 'stick' });
  assert.equal(!!alternative.strategyDecision?.changed, true);
  assert.equal(alternative.strategy, 'craft');
  const chosen = await agent.skills.obtain({ item: 'stick', mode: 'execute', waitMs: 1000 });
  assert.equal(chosen.state, 'completed');
  assert.ok(stock.stick > 0);
  assert.equal((await memory('strategy_stats', { tool: 'obtain', strategy: 'craft' })).strategies[0].successes, 1);
  stock.stick = 0;
  const before = (await memory('strategy_stats', { tool: 'obtain' })).strategies;
  const paused = Promise.withResolvers();
  agent.backend.state = () => paused.promise;
  const queued = await agent.skills.obtain({ item: 'stick', mode: 'execute' });
  await agent.queue.handle({ action: 'replace_pending', steps: [] });
  paused.resolve({ health: 20 });
  await agent.queue._loopPromise;
  assert.equal((await memory('episodes', { taskId: queued.jobId, tool: 'obtain' })).episodes[0].outcome, 'cancelled');
  assert.deepEqual((await memory('strategy_stats', { tool: 'obtain' })).strategies, before);
});

test('navigation completion, not start or status reads, teaches the result and settles the right goal', async (t) => {
  const { agent, backend, memory } = fixture(t);
  const gate = Promise.withResolvers();
  backend.findBlocks = async () => gate.promise;
  const started = await agent.goals.start({ kind: 'mine', block: 'stone', waitMs: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  const taskId = backend.nav.active.taskId;
  assert.equal((await agent.goals.handle({ action: 'get', id: started.id })).goal.state, 'running');
  assert.equal((await memory('episodes')).count, 0);
  gate.resolve({ blocks: [] });
  await agent.goals.runs.get(started.id);
  assert.equal((await agent.goals.handle({ action: 'get', id: started.id })).goal.state, 'failed');
  await backend.path({ taskId });
  assert.equal((await memory('episodes', { taskId })).count, 1);
  assert.equal((await memory('strategy_stats', { tool: 'mine' })).strategies[0].failures, 1);
  assert.equal((await memory('episodes', { tool: 'goal' })).episodes[0].outcome, 'failed');
  const trace = await memory('episodes', { taskId: started.id });
  assert.deepEqual(trace.episodes.map((r) => r.tool), ['goal', 'mine']);
  assert.equal(trace.episodes[0].childTaskId, taskId);
  assert.equal(trace.episodes[1].parentTaskId, started.id);
  const follow = await backend.nav.follow({ target: 'Alex', waitMs: 0 });
  await backend.nav.stop({ taskId: follow.taskId });
  assert.equal((await memory('episodes', { taskId: follow.taskId })).episodes[0].scored, false);
});

test('route ranking respects validation, cost ceiling and pinned shapes; scores adapt to newer failures', (t) => {
  const { hub, scope, backend } = fixture(t);
  const learn = (strategy, result) => hub.learning.begin(scope, 'route', 'descent', strategy).finish(result);
  for (let i = 0; i < 4; i++) { learn('ramp', 'failed'); learn('spiral', 'completed'); }
  const options = backend.nav._routePlanOptions({ x: 0, y: 65, z: 0 }, null, { depth: 8 });
  const blockAt = (x, y) => y < 65 ? { name: 'stone', solid: true } : { name: 'air', isAir: true };
  const plan = planAccessRoute({ ...options, blockAt });
  assert.equal(plan.shape, 'spiral');
  assert.equal(plan.strategyDecision.baseline, 'ramp');
  assert.equal(planAccessRoute({ ...options, shape: 'ramp', blockAt }).shape, 'ramp');
  assert.equal(planAccessRoute({ ...options, depth: 2, blockAt }).shape, 'ramp');
  assert.equal(planAccessRoute({ ...options, blockAt, isProtected: () => true }).ok, false);
  for (let i = 0; i < 9; i++) { learn('ramp', 'completed'); learn('spiral', 'failed'); }
  assert.equal(planAccessRoute({ ...options, blockAt }).shape, 'ramp');
});

test('clearing scoped episodes keeps learned experience; clearing experience prevents reusing old scores', async (t) => {
  const { hub, scope, memory, backend } = fixture(t);
  const b = { ...scope, worldId: 'other' };
  for (const s of [b, scope]) {
    backend.worldIdentity.id = s.worldId;
    hub.learning.begin(s, 'craft', 'stick', 'take_ready').finish('completed');
  }
  await assert.rejects(memory('clear_episodes'), { code: 'INVALID_ARGS' });
  await assert.rejects(memory('clear_episodes', { allScopes: true, confirm: true }), { code: 'INVALID_ARGS' });
  assert.equal((await memory('clear_episodes', { confirm: true })).removed, 1);
  assert.equal((await memory('strategy_stats')).count, 1);
  assert.equal((await memory('episodes', { allScopes: true })).total, 1);
  await memory('clear_experiences', { confirm: true });
  assert.equal((await memory('strategy_stats')).count, 0);
  assert.equal(hub.learning.stats({ scope: b }).count, 1);
});

test('route execution teaches the verified layout once and pure previews never count', async (t) => {
  const { backend, memory } = fixture(t);
  let position = { x: 0, y: 65, z: 0 };
  const dug = new Set();
  const key = (p) => [p.x, p.y, p.z].join(',');
  backend.state = () => ({ inWorld: true, position, health: 20 });
  backend.blocksAt = async ({ positions }) => ({ blocks: positions.map((p) =>
    p.y < 65 && !dug.has(key(p)) ? { ...p, name: 'stone', solid: true } : { ...p, name: 'air', isAir: true }) });
  backend.interact = async (p) => {
    dug.add(key(p));
    return { ok: true, broken: true, blockBefore: 'stone' };
  };
  backend.nav._runNoDigToStand = async (_, stand) => {
    position = { ...stand };
    return { ok: true };
  };
  const args = { shape: 'ramp', depth: 3, direction: 'east' };
  assert.equal((await backend.nav.navAction({ ...args, action: 'route_plan' })).ok, true);
  assert.equal((await memory('episodes')).total, 0);
  const built = await backend.nav.navAction({ ...args, action: 'route_build' });
  assert.equal(built.state, 'completed', JSON.stringify(built.error));
  const trace = await memory('episodes', { taskId: built.taskId });
  assert.equal(trace.total, 1);
  assert.equal(trace.episodes[0].achieved, 3);
  assert.equal((await memory('strategy_stats', { tool: 'route', target: 'descent', strategy: 'ramp' })).strategies[0].successes, 1);
});

test('changing saves mid-execution cannot teach either save; danger-related stops stay out of scores', async (t) => {
  const { hub, backend, scope, memory } = fixture(t);
  const pending = hub.learning.begin(scope, 'craft', 'stick', 'take_ready');
  backend.worldIdentity.id = 'B';
  pending.finish('completed');
  assert.equal((await memory('episodes')).total, 0);
  backend.worldIdentity.id = 'A';
  assert.equal((await memory('episodes')).episodes[0].reason, 'SCOPE_CHANGED');
  hub.learning.begin(scope, 'mine', 'ore', 'mine').finish('failed', { reason: 'DANGER_LOW_HEALTH' });
  assert.equal((await memory('strategy_stats', { allScopes: true })).count, 0);
});

test('per-batch receipts separate multiple obtain tasks sharing one queue job', async (t) => {
  const { agent, stock, memory } = fixture(t);
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  agent.skills.container = async ({ item }) => {
    ready.resolve();
    await release.promise;
    stock[item] = 1;
    return { ok: true };
  };
  const submit = () => agent.skills.obtain({ item: 'stick', mode: 'execute', waitMs: 0 });
  const first = await submit();
  await ready.promise;
  const next = await submit();
  assert.equal(first.jobId, next.jobId);
  assert.notEqual(first.batchId, next.batchId);
  await agent.queue.handle({ action: 'cancel', pendingOnly: true });
  release.resolve();
  await agent.queue._loopPromise;
  assert.equal(agent.queue.batchResult(first.batchId).state, 'completed');
  assert.equal(agent.queue.batchResult(next.batchId).state, 'cancelled');
  const rows = await memory('episodes', { tool: 'obtain', taskId: first.jobId });
  assert.deepEqual(rows.episodes.map((r) => r.outcome), ['completed', 'cancelled']);
  assert.equal((await memory('strategy_stats', { tool: 'obtain' })).strategies[0].attempts, 1);
});

test('a capped episode history does not reset cumulative stats or expose raw attempts to retrieval', async (t) => {
  const stateDir = temp(t);
  const scope = { serverKey: 'test', dimension: 'overworld' };
  const hub = new MemoryHub({ stateDir, maxEpisodes: 20, embedding: { mode: 'local' } });
  for (let i = 0; i < 24; i++) {
    hub.learning.begin(scope, 'mine', 'ore', 'mine', { taskId: 'private-' + i }).finish('completed', { achieved: 1 });
  }
  assert.equal(hub.episodes.list({ scope }).total, 20);
  const result = await hub.contextPack({ scope, query: 'ore' });
  assert.equal(result.grouped.experience[0].data.performance.attempts, 24);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
  const hints = await hub.directiveHints({ scope, query: 'ore' });
  assert.equal(hints.experiences[0].performance.successes, 24);
  assert.equal(hints.experiences[0].history, undefined);
});

test('episode write failure cannot turn a successful physical action into a retry', async (t) => {
  const { agent, hub, stock } = fixture(t);
  hub.learning.logger = { warn() {} };
  hub.episodes.append = () => { throw new Error('disk unavailable'); };
  agent.skills.container = async () => { stock.stick = 1; return { withdrawn: { stick: 1 } }; };
  const craft = await agent.skills.craft({ item: 'stick', strategy: 'take_ready' });
  assert.equal(craft.ok, true);
  assert.equal(hub.learning.stats().count, 0);
});

test('an unreadable history never gets replaced by automatic learning', (t) => {
  const stateDir = temp(t);
  const file = path.join(stateDir, 'experience-memory.json');
  writeFileSync(file, '{truncated');
  const hub = new MemoryHub({ stateDir });
  hub.learning.begin({}, 'mine', 'ore', 'mine').finish('completed');
  assert.equal(hub.experience.summary().readOnly, true);
  assert.equal(readFileSync(file, 'utf8'), '{truncated');
  assert.equal(hub.learning.stats().count, 0);
});

test('failed summary persistence leaves the last published score intact and keeps the episode', (t) => {
  const { hub, scope } = fixture(t);
  hub.learning.logger = { warn() {} };
  const run = (outcome) => hub.learning.begin(scope, 'craft', 'stick', 'craft_direct').finish(outcome);
  run('completed');
  hub.experience._write = () => { throw new Error('disk unavailable'); };
  run('failed');
  assert.equal(hub.episodes.list({ scope }).total, 2);
  assert.equal(hub.learning.stats({ scope }).strategies[0].attempts, 1);
});

test('trace keeps nested step and attempt IDs, time only breaks well-supported strategy ties', async t => {
  const { agent, memory } = fixture(t);
  const { runtimeFor } = await import('../../src/legacy/core/task-runtime.js');
  const runtime = runtimeFor(agent);
  const learning = agent.memoryHub.learning;
  const scope = scopeFromAgent(agent);
  const dispatch = agent.dispatch;
  agent.dispatch = async () => {
    learning.begin(scope, 'harvest', 'ore', 'helper').finish('failed', { reason: 'NO_EXTRA_BREAK' });
    return { ok: true };
  };
  try {
    await runtime.within({ stepId: 'parent' }, () => runtime.step('mine', {}, 'child'));
  } finally { agent.dispatch = dispatch; }
  const event = (await memory('episodes', { taskId: 'parent' })).episodes[0];
  assert.equal(event.stepId, 'child');
  assert.ok(event.attemptId);
  assert.equal((await memory('episodes', { taskId: event.attemptId })).count, 1);
  for (let i=0; i<2; i++) learning.begin(scope, 'harvest', 'ore', 'helper').finish('failed', { reason: 'NO_EXTRA_BREAK' });
  assert.equal(learning.choose(scope, 'harvest', 'ore', ['helper','manual']).selected, 'manual');
  const stats = ['slow', 'fast'].map((strategy,i) => ({ strategy, attempts: 5, score: 0.85, meanDurationMs: i ? 100 : 500, meanMoves: 2 }));
  learning.stats = () => ({ strategies: stats });
  const select = () => learning.choose(scope, 'craft', 'torch', ['slow','fast']).selected;
  assert.equal(select(), 'fast');
  stats[1].attempts = 1;
  assert.equal(select(), 'slow');
});
