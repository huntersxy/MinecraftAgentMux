import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/legacy/config.js';
import { McAgent } from '../../src/legacy/core/agent.js';
import { MemoryHub } from '../../src/legacy/core/memory/hub.js';
import { scopeFromAgent } from '../../src/legacy/core/memory/scope.js';
import { validateToolArgs } from '../../src/legacy/tools/registry.js';
import { CompanionRuntime, formatWorkerUpdate } from '../../integrations/dsh-companion-plugin/lib/runtime.js';

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-boundary-'));
  const config = loadConfig({ runDir: dir, serversConfigFile: path.join(dir, 'servers.json'), memory: { embedding: { mode: 'local' } } });
  const agent = new McAgent({ config });
  agent.session = { host: 'example.test', port: 25565 };
  agent.backend = {
    worldIdentity: { id: 'A' }, lastState: { game: { dimension: 'overworld' }, position: { x: 0, y: 64, z: 0 } },
    capabilities: () => ({ state: true }),
    state() { return this.lastState; },
  };
  t.after(() => {
    agent.companion.shutdown();
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return agent;
}

test('environment local mode wins over a remote URL in both engines, including indexing and worker recall', async (t) => {
  const env = { ...process.env };
  t.after(() => {
    for (const name of ['MC_AGENT_EMBEDDING_MODE', 'MC_AGENT_EMBEDDING_TIMEOUT_MS']) {
      if (env[name] == null) delete process.env[name];
      else process.env[name] = env[name];
    }
  });
  process.env.MC_AGENT_EMBEDDING_MODE = 'local';
  process.env.MC_AGENT_EMBEDDING_TIMEOUT_MS = '1234';
  const agent = fixture(t);
  const config = loadConfig({ runDir: agent.config.runDir, serversConfigFile: agent.config.serversConfigFile,
    memory: { embedding: { mode: 'remote', url: 'https://example.invalid/v1' } } });
  assert.equal(config.memory.embedding.mode, 'local');
  let requests = 0;
  const hub = new MemoryHub({ stateDir: agent.config.stateDir, embedding: config.memory.embedding,
    fetchImpl: async () => { requests++; throw Error('unexpected request'); } });
  for (const store of [hub.rag, hub.experience]) assert.equal(store.embeddingTimeoutMs, 1234);
  const scope = scopeFromAgent(agent);
  hub.experience.record({ scope, task: 'fetch wheat', summary: 'farm' });
  await hub.handle({ action: 'reindex' }, scope);
  await hub.contextPack({ scope, query: 'wheat' });
  await hub.directiveHints({ scope, query: 'wheat' });
  await hub.experience.search({ scope, query: 'wheat' });
  assert.equal(requests, 0);
});

test('single deletion requires explicit keys, bulk operations require confirmation and never span scopes', async (t) => {
  const agent = fixture(t);
  const hub = agent.memoryHub;
  const a = scopeFromAgent(agent);
  const b = { ...a, worldId: 'B' };
  for (const scope of [a, b]) {
    hub.world.remember({ scope, key: 'base', value: 'gate' });
    hub.experience.record({ scope, task: 'wheat', summary: 'farm' });
  }
  const foreignId = hub.experience.list({ scope: b }).experiences[0].id;
  for (const args of [{ action: 'forget_experience' }, { action: 'forget_experience', id: '  ' },
    { action: 'forget' }, { action: 'forget', category: 'general' }, { action: 'clear_world' },
    { action: 'clear_experiences' }, { action: 'clear_experiences', confirm: true, allScopes: true }]) {
    await assert.rejects(agent.dispatch('memory', args), { code: 'INVALID_ARGS' });
  }
  assert.equal((await agent.dispatch('memory', { action: 'forget_experience', id: foreignId })).removed, 0);
  assert.equal(hub.world.summary().entries, 2);
  assert.equal(hub.experience.summary().entries, 2);
  for (const action of ['clear_world', 'clear_experiences']) {
    const args = validateToolArgs('mc_memory', { action, confirm: true });
    assert.equal((await agent.dispatch('memory', args)).removed, 1);
  }
  assert.equal(hub.world.summary(b).entries, 1);
  assert.equal(hub.experience.list({ scope: b }).total, 1);
});

test('memory and assistant use identical four-domain retrieval and exclude expired evidence', async (t) => {
  const agent = fixture(t);
  const scope = scopeFromAgent(agent);
  agent.memory.remember({ scope, key: 'bluegate', value: 'bluegate' });
  agent.memory.remember({ scope, key: 'stale', value: 'bluegate', ttlMs: 1 });
  agent.experienceMemory.record({ scope, task: 'bluegate', summary: 'use gate' });
  agent.incidents.observeChat(
    { position: 'system', text: 'AgentBot walked into a cactus' },
    { username: 'AgentBot', scope, position: { x: 0, y: 64, z: 2 } },
  );
  const hazard = Object.values(agent.incidents.data.hazards)[0];
  assert.equal(hazard.sourceName, 'cactus');
  hazard.lastAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (const action of ['search', 'rag_search', 'context_pack', 'stats', 'rag_status']) {
    const args = { action, query: 'bluegate' };
    const direct = await agent.dispatch('memory', args);
    const assist = (await agent.dispatch('assist', { command: 'memory', args })).result;
    assert.equal(direct.action, assist.action);
    if (direct.hits) {
      assert.deepEqual(direct.hits.map((h) => h.docId), assist.hits.map((h) => h.docId));
      assert.equal(direct.hits.some((h) => h.data.key === 'stale' || h.data.kind === 'hazard'), false);
      assert.ok(direct.hits.some((h) => h.domain === 'world' && h.distance === null));
      assert.ok(direct.hits.some((h) => h.domain === 'experience'));
    } else assert.equal(direct.domains.world.entries, 1);
  }
});

test('facts, stations, hazards, containers, waypoints and experience are isolated by save and dimension', async (t) => {
  const agent = fixture(t);
  const a = scopeFromAgent(agent);
  const pos = { x: 2, y: 64, z: 3 };
  agent.memory.rememberPlacement({ scope: a, blockName: 'furnace', pos });
  agent.experienceMemory.record({ scope: a, task: 'furnace', summary: 'fuel' });
  agent.incidents.recordDamage({ attacker: { name: 'zombie' }, damage: 2, position: pos }, { scope: a });
  assert.equal(agent.incidents.isKnownEntityHostile('zombie', a), true);
  assert.equal(agent.incidents.findRiskNear(pos, { scope: a }), null);
  agent.incidents.observeChat(
    { position: 'system', text: 'AgentBot walked into a cactus' },
    { username: 'AgentBot', scope: a, position: pos },
  );
  assert.equal(agent.incidents.findRiskNear(pos, { scope: a }).sourceName, 'cactus');
  agent.skills.chestMemory.record({ ...a, pos, items: [{ name: 'furnace', count: 1 }] });
  await agent.skills.waypoint({ action: 'save', name: 'base', ...pos });
  for (const [worldId, dimension] of [['A', 'the_nether'], ['B', 'overworld']]) {
    agent.backend.worldIdentity.id = worldId;
    agent.backend.lastState.game.dimension = dimension;
    const scope = await agent._memoryScope();
    assert.equal((await agent.dispatch('memory', { action: 'context_pack' })).count, 0);
    assert.ok((await agent.dispatch('memory', { action: 'search', query: 'furnace', allScopes: true })).count > 0);
    assert.equal((await agent.dispatch('memory', { action: 'search_experiences', query: 'furnace' })).count, 0);
    assert.equal(agent.incidents.findRiskNear(pos, { scope }), null);
    assert.equal(agent.memory.findPlacements({ scope }).length, 0);
    assert.equal(agent.skills.chestMemory.listNearby(scope).length, 0);
    assert.equal((await agent.skills.waypoint()).count, 0);
    assert.equal((await agent.skills.waypoint({ action: 'delete', name: 'base' })).deleted, false);
    await agent.skills.waypoint({ action: 'save', name: 'base', ...pos, x: 90 });
  }
  agent.backend.worldIdentity.id = 'A';
  assert.equal((await agent.skills.waypoint({ action: 'get', name: 'base' })).waypoint.x, 2);
  assert.equal((await agent.dispatch('memory', { action: 'search', query: 'furnace', domains: ['chests'] })).count, 1);
  assert.equal((await agent.dispatch('memory', { action: 'stats' })).domains.chests.containers, 1);
});

test('DSH receives scoped context and outcome-specific experience; missing references never bind to the latest directive', { skip: 'legacy DSH companion runtime rewritten for layered API; covered by app-companion-runtime/http-layer-api tests' }, async (t) => {
  const agent = fixture(t);
  const companion = agent.companion;
  const scope = scopeFromAgent(agent);
  const first = await companion.sendDirective({ text: 'mine iron' });
  await companion.sendDirective({ text: 'plant wheat' });
  const unbound = companion.reportToChat({ summary: 'missing tool', status: 'blocked' });
  assert.equal(unbound.report.experienceSkipped, 'MISSING_TASK_REFERENCE');
  assert.equal(agent.experienceMemory.summary().entries, 0);
  for (const [status, summary] of [['failed', 'wood'], ['completed', 'stone'], ['failed', 'lava']]) {
    companion.reportToChat({ directiveId: first.directive.id, status, summary });
  }
  const duplicate = companion.reportToChat({ directiveId: first.directive.id, status: 'failed', summary: 'lava' });
  assert.equal(duplicate.experience.duplicate, true);
  const rows = agent.experienceMemory.list({ scope }).experiences;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.find((e) => e.outcome === 'failed').history.map((a) => a.summary), ['wood', 'lava']);
  assert.equal(rows.find((e) => e.outcome === 'completed').summary, 'stone');
  agent.memory.remember({ scope, key: 'iron', note: 'ore tunnel' });
  const next = await companion.sendDirective({ text: 'mine iron' });
  const wakeup = companion.listWakeups({ audience: 'worker' }).wakeups.find((w) => w.id === next.wakeupId);
  const prompt = formatWorkerUpdate({ type: 'owner_directives', directives: [next.directive], wakeups: [wakeup] }, { mcpServerName: 'test' });
  assert.match(prompt, /overworld/);
  assert.match(prompt, /ore tunnel/);
  assert.match(prompt, /stone/);
  agent.backend.worldIdentity.id = 'B';
  const late = companion.reportToChat({ directiveId: first.directive.id, status: 'failed', summary: 'late' });
  assert.equal(late.report.experienceSkipped, 'SCOPE_MISMATCH');
  assert.equal(companion.pendingDirectivesCount(), 0);
  assert.equal(companion.listWakeups({ audience: 'worker' }).count, 0);
  assert.equal((await companion.sendDirective({ text: 'mine iron' })).experiences, undefined);
});

test('plugin filters mixed world hints and ignores stale completion when retiring a Worker', { skip: 'legacy DSH companion runtime rewritten for layered API; covered by app-companion-runtime/http-layer-api tests' }, async () => {
  const a = { serverKey: 'example.test', dimension: 'overworld', worldId: 'A' };
  const b = { ...a, worldId: 'B' };
  const config = { mcpServerName: 'test' };
  const prompt = formatWorkerUpdate({ type: 'owner_directives', wakeups: [
    { scope: a, data: { directiveId: 1, scope: a, memoryContext: 'old coords' } },
    { scope: b, data: { directiveId: 2, scope: b, memoryContext: 'new coords' } },
  ] }, config);
  assert.match(prompt, /new coords/);
  assert.doesNotMatch(prompt, /old coords/);
  let retired = 0;
  const runtime = {
    config, chatSessionId: 'test', ctx: { agents: new Map([['test', { steer() {} }]]) },
    workerPrimaryKey: 'directive', workerThreads: new Map([['directive', {}]]),
    _latestDirectiveId: 2, _workerWorld: JSON.stringify([b.serverKey, b.worldId, b.dimension]),
    _preloadMcpTools() {}, _dropWorkerThread() { retired++; },
  };
  const report = (scope, directiveId) => CompanionRuntime.prototype._deliverChat.call(runtime, {
    type: 'event', wakeup: { scope, kind: 'worker_report', data: { directiveId, status: 'completed', summary: 'done' } },
  });
  await report(a, 2);
  await report(b, 1);
  await report(b, null);
  assert.equal(retired, 0);
  await report(b, 2);
  assert.equal(retired, 1);
});

test('connection-only namespaces fail closed and an explicit world id works across backends', () => {
  const session = { host: 'shared.test', port: 25565, unverifiedWorldId: 'one' };
  const a = scopeFromAgent({ session, backend: {} });
  const b = scopeFromAgent({ session: { ...session, unverifiedWorldId: 'two' }, backend: {} });
  assert.notEqual(a.worldId, b.worldId);
  session.memoryWorldId = 'survival';
  const client = scopeFromAgent({ session, backend: { lastState: { dimension: 'minecraft:overworld' } } });
  const protocol = scopeFromAgent({ session, backend: { worldIdentity: { id: 'protocol' } } });
  assert.deepEqual(client, protocol);
  assert.equal(client.worldId, 'survival');
});
