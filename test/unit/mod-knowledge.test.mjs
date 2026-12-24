import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import { loadConfig } from '../../src/legacy/config.js';
import { McAgent } from '../../src/legacy/core/agent.js';
import { applyModdedRegistry, serverModInfo } from '../../src/legacy/core/modded-registry.js';
import { ModGuides } from '../../src/legacy/core/mods/guides.js';
import { ServerMods, parseModFacts } from '../../src/legacy/core/mods/server-mods.js';
import { UnifiedNavigator } from '../../src/legacy/core/unified-navigator.js';
import { validateToolArgs } from '../../src/legacy/tools/registry.js';
import { MineflayerBackend } from '../../src/legacy/backends/mineflayer.js';
import { HeadlessMcBackend } from '../../src/legacy/backends/headlessmc.js';
import { formatWorkerUpdate } from '../../integrations/dsh-companion-plugin/lib/runtime.js';

function fixture(t, snapshot = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-server-mods-'));
  const config = loadConfig({ runDir: dir, serversConfigFile: path.join(dir, 'unused.json'), memory: { embedding: { mode: 'local' } } });
  const agent = new McAgent({ config });
  agent.session = { host: 'a.test', port: 25565, version: '1.21.1', username: 'Robot' };
  const backend = {
    name: 'test', connected: true, inWorld: true, serverModInfo: serverModInfo(snapshot),
    capabilities: () => ({ state: true }),
    state: () => ({ connected: true, inWorld: true, health: 20, position: { x: 0.5, y: 64, z: 0.5 } }),
  };
  agent.backend = backend;
  agent.serverMods.bind(backend);
  agent.companion.config.owner = 'Alex';
  const call = (name, args) => agent.dispatch(name, validateToolArgs(name, args));
  const chat = (body, sender = 'Alex') => agent.events.emitEvent('chat', { text: '<' + sender + '> ' + body });
  t.after(() => {
    agent.companion.shutdown();
    agent.idle.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return { agent, backend, call, chat };
}

test('loader evidence includes a utility with no content; old snapshots fall back to namespaces and ping', async (t) => {
  const { agent, backend, call } = fixture(t, { mods: ['decor'], modListComplete: true,
    loadedMods: [{ id: 'treeharvester', version: '3', name: 'Tree Harvester' }, { id: 'decor', version: '1' }] });
  const all = await call('world', { action: 'modded_registry', kind: 'mods' });
  assert.equal(all.complete, true);
  assert.equal(all.count, 2);
  assert.equal(all.helpers[0].trigger, 'unknown');
  assert.equal(all.helpers[0].trusted, false);
  assert.equal(all.mods[0].version, '3');
  backend.serverModInfo = serverModInfo({ mods: ['ae2'] });
  agent.serverMods.bind(backend, { forgeData: { mods: ['example@1'] } });
  const fallback = await call('assist', { command: 'memory', args: { action: 'mods' } });
  assert.equal(fallback.result.complete, false);
  assert.deepEqual(fallback.result.mods.map((row) => row.source), ['ping', 'namespace']);
  assert.equal(fallback.result.helpers.length, 0);
});

test('guide retrieval combines matching book, bilingual curated source, paging and explicit HTTPS lookup', async (t) => {
  const { agent, call } = fixture(t, { mods: ['ae2'], guides: [
    { mod: 'ae2', path: 'assets/ae2/ae2guide/items-blocks-machines/charger.md',
      text: '--- title: Charger --- Hand power with [crank]. ' + 'more information '.repeat(80) },
    { mod: 'example', path: 'data/example/patchouli_books/manual/zh_cn/entries/start.json', text: '自定义机器 先设置线圈' },
  ] });
  const requests = [];
  agent.serverMods.guides.fetch = async (url, options) => {
    requests.push(url);
    assert.equal(options.redirect, 'error');
    return new Response('<nav>noise</nav><article><script>run()</script><p>reference text</p></article>');
  };
  const args = { action: 'mod_guide', mod: 'AE', query: '充能器' };
  const local = await call('world', args);
  assert.ok(local.pages.some((p) => p.text.includes('[crank]')));
  assert.ok(local.pages.some((p) => p.source === 'reference' && p.text.includes('木曲柄')));
  const book = local.pages.find((p) => p.source === 'book');
  assert.equal(book.nextOffset, 900);
  const next = await call('world', { action: 'mod_guide', page: book.path, offset: book.nextOffset });
  assert.equal(next.pages[0].offset, 900);
  const custom = await call('assist', { command: 'observe', args: { action: 'mod_guide', query: '线圈' } });
  assert.equal(custom.result.pages[0].mod, 'example');
  await call('world', { ...args, page: 'https://example.invalid/arbitrary', online: true });
  assert.equal(requests.length, 0);
  const online = await call('world', { ...args, online: true });
  assert.deepEqual(requests, ['https://guide.appliedenergistics.org/1.21.1/items-blocks-machines/charger/']);
  assert.equal(online.pages.find((p) => p.source === 'reference').onlineText, 'reference text');
  agent.serverMods.guides.fetch = async () => { throw Error('offline'); };
  const offline = await call('world', { ...args, online: true });
  assert.equal(offline.pages.find((p) => p.source === 'reference').onlineError, 'GUIDE_UNAVAILABLE');
  assert.ok(offline.pages.some((p) => p.source === 'book'));
  const otherVersion = new ModGuides({ minecraft: '1.20.1' });
  assert.equal(otherVersion.search({ query: 'ae2:charger', automatic: true }).length, 0);
});

test('player facts survive reconnection, respect corrections and never cross server boundaries', async (t) => {
  const { agent, backend, call, chat } = fixture(t);
  for (const message of ['这里有一键砍树吗？', '我希望能装一键砍树', '如果有一键砍树就好了']) chat(message);
  chat('本服有一键砍树', 'Robot');
  assert.equal(agent.serverMods.facts().length, 0);
  chat('本服有一键砍树，按住Shift砍树。', 'Bob');
  assert.equal(agent.serverMods.helpers()[0].trusted, false);
  chat('这服装了一键砍树');
  assert.equal(agent.serverMods.helpers()[0].trigger, 'unknown');
  chat('本服有一键砍树，按住Shift砍树');
  const restored = new ServerMods(agent);
  restored.bind(backend);
  assert.equal(restored.harvestHelper('example:pine_log').trigger, 'sneak');
  assert.doesNotMatch(readFileSync(restored.file, 'utf8'), /按住Shift砍树/);
  chat('本服没有一键砍树', 'Bob');
  assert.equal(agent.serverMods.helpers()[0].enabled, true);
  chat('一键砍树已经关闭');
  assert.equal(agent.serverMods.harvestHelper('oak_log'), null);
  await call('memory', { action: 'remember_mod', mod: 'custom tree', capability: 'tree_felling', trigger: 'automatic' });
  assert.equal(agent.serverMods.harvestHelper('oak_log').trigger, 'automatic');
  agent.session.host = 'b.test';
  assert.equal(agent.serverMods.facts().length, 0);
  agent.session.host = 'a.test';
  await assert.rejects(call('memory', { action: 'forget_mod' }), { code: 'INVALID_ARGS' });
  assert.equal((await call('memory', { action: 'forget_mod', mod: 'custom tree' })).removed, 1);
  assert.equal(parseModFacts('本服有个叫建筑助手的mod')[0].mod, '建筑助手');
});

test('Worker and assistant see relevant server hints without a live registry, and failed obtain shows a guide', { skip: 'legacy DSH companion runtime rewritten for layered API; server hints now flow through context providers' }, async (t) => {
  const { agent, backend, call, chat } = fixture(t);
  chat('本服有一键砍树');
  const order = await agent.companion.sendDirective({ text: '去砍树收集木材' });
  const wakeups = agent.companion.listWakeups({ audience: 'worker' }).wakeups;
  const prompt = formatWorkerUpdate({ type: 'owner_directives', directives: [order.directive], wakeups }, { mcpServerName: 'test' });
  assert.match(prompt, /一键砍树/);
  assert.doesNotMatch(agent.serverMods.hints('查看农田的小麦'), /一键砍树/);
  const pack = await call('memory', { action: 'context_pack', query: 'AE2 充能器' });
  assert.match(pack.modHints, /木曲柄/);
  agent.skills._gatherCraftContext = async () => ({
    backend, inv: { counts: {} }, recRes: {}, knownContainers: [], unindexedContainers: [], nearbyWorkstations: {},
  });
  const result = await call('obtain', { item: 'ae2:charger', mode: 'plan' });
  assert.equal(result.feasible, false);
  assert.match(result.modHints, /木曲柄/);
});

function forest(t) {
  const { agent, backend, chat } = fixture(t);
  const cells = new Map();
  const key = (p) => [p.x, p.y, p.z].join(',');
  for (let y = 64; y < 68; y++) cells.set(key({ x: 1, y, z: 0 }), 'example:birch_log');
  cells.set('1,68,0', 'example:birch_leaves');
  const calls = [];
  backend.blocksAt = async ({ positions }) => ({ blocks: positions.map((p) => {
    const name = cells.get(key(p)) || 'air';
    return { ...p, name, isAir: name === 'air', solid: name !== 'air', loaded: true };
  }) });
  backend.findBlocks = async ({ blocks }) => ({ blocks: [...cells].filter(([, name]) => blocks.includes(name))
    .map(([k, name]) => { const [x, y, z] = k.split(',').map(Number); return { x, y, z, name }; }) });
  backend.inventory = async () => ({ items: [{ name: 'iron_axe', count: 1 }], counts: { iron_axe: 1 } });
  backend.equip = async (args) => { calls.push(args.item); return { ok: true }; };
  backend.interact = async (args) => { calls.push('ordinary'); cells.delete(key(args)); return { ok: true, broken: true }; };
  backend.digWithStance = async () => {
    calls.push('sneak');
    for (const [id, name] of cells) if (name.endsWith('_log')) cells.delete(id);
    return { ok: true, broken: true };
  };
  const nav = new UnifiedNavigator({ backend });
  const args = { block: 'example:birch_log', count: 4, collect: false };
  return { agent, backend, cells, calls, nav, args, chat };
}

test('bulk harvest uses a confirmed trigger once and credits only observed additional breaks', async (t) => {
  const { nav, args, calls, chat } = forest(t);
  chat('本服有一键砍树，按住 Shift 砍树');
  const result = await nav.mine(args);
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.result.mined, 4);
  assert.equal(result.result.helper.observedExtra, 3);
  assert.deepEqual(calls, ['iron_axe', 'sneak']);
});

test('single block, protected, disabled and unconfirmed helpers cannot trigger a bulk modifier', async (t) => {
  const { agent, nav, args, cells, calls, chat } = forest(t);
  chat('本服有一键砍树，按住 Shift 砍树', 'Bob');
  await nav.mine({ ...args, count: 2 });
  assert.ok(!calls.includes('sneak'));
  chat('本服有一键砍树，按住 Shift 砍树');
  await nav.mine({ x: 1, y: 66, z: 0, collect: false });
  assert.ok(!calls.includes('sneak'));
  cells.set('1,64,0', args.block);
  cells.set('1,65,0', args.block);
  nav.worldMemory = { isProtectedFromMining: () => ({ protected: true }) };
  assert.equal((await nav.mine(args)).reason, 'PROTECTED_BLOCK');
  nav.worldMemory = null;
  await nav.mine({ ...args, useHelpers: false });
  assert.ok(!calls.includes('sneak'));
  assert.equal(agent.serverMods.helpers()[0].trusted, true);
});

test('both backends release the temporary sneak control on dig errors', async () => {
  const signal = new AbortController().signal;
  const changes = [];
  const fail = async () => { throw Error('interrupted'); };
  const bot = { getControlState: () => false, setControlState: (key, pressed) => changes.push([key, pressed]) };
  await assert.rejects(MineflayerBackend.prototype.digWithStance.call({
    bot, _requireInWorld: () => bot, _waitTicks: async () => {}, interact: fail,
  }, { signal }), /interrupted/);
  assert.deepEqual(changes, [['sneak', true], ['sneak', false]]);
  const commands = [];
  await assert.rejects(HeadlessMcBackend.prototype.digWithStance.call({
    instance: 'test', _tool: async (_, { command }) => { commands.push(command); return 'ok'; }, interact: fail,
  }, { signal }), /interrupted/);
  assert.deepEqual(commands, ['key left.shift -indefinite', 'key left.shift -release']);
});

test('passive server assistance is measured without guessing keys, and failed triggers back off', async (t) => {
  const { nav, args, backend, chat, calls } = forest(t);
  chat('这里有一键砍树');
  backend.interact = backend.digWithStance;
  backend.digWithStance = async () => { throw new Error('unconfirmed modifier'); };
  const passive = await nav.mine(args);
  assert.equal(passive.result.helper.activated, false);
  assert.equal(passive.result.helper.observedExtra, 3);
  assert.equal(calls.length, 2);

  const other = forest(t);
  other.chat('这个服有一键砍树，需要潜行');
  let attempts = 0;
  other.backend.digWithStance = async (request) => { attempts++; return other.backend.interact(request); };
  const normal = await other.nav.mine(args);
  assert.equal(normal.result.mined, 4);
  assert.equal(normal.result.helper.observedExtra, 0);
  assert.equal(normal.result.helper.fallback, true);
  assert.equal(attempts, 2);
});

test('changed registry requires re-confirmation and a custom mod key is advisory only', async (t) => {
  const { agent, backend, chat } = fixture(t, { hash: 'first' });
  chat('本服有一键砍树，按住Shift砍树');
  assert.equal(agent.serverMods.harvestHelper('oak_log').trusted, true);
  backend.serverModInfo = serverModInfo({ hash: 'second' });
  agent.serverMods.bind(backend);
  assert.equal(agent.serverMods.harvestHelper('oak_log').trusted, false);
  chat('本服安装了连锁挖矿，按住 V');
  assert.match(agent.serverMods.hints('去采矿'), /V/);
  assert.equal(agent.serverMods.harvestHelper('example:silver_ore').trigger, 'key');
});

test('disconnected guide access cannot expose a prior server book or installation list', async (t) => {
  const { agent, call } = fixture(t, { mods: ['example'], guides: [
    { mod: 'example', path: 'assets/example/guide/start.md', text: 'previous server book' },
  ] });
  agent.serverMods.unbind();
  agent.session = null;
  agent.backend = null;
  assert.equal((await call('world', { action: 'mod_guide', mod: 'example' })).count, 0);
  assert.equal((await call('memory', { action: 'mods' })).count, 0);
  await assert.rejects(call('memory', { action: 'remember_mod', mod: 'helper' }), { code: 'INVALID_ARGS' });
});

test('v3 snapshot crosses the HTTP adapter boundary and both clients see the same book and utility', async (t) => {
  const snapshot = { ok: true, hash: 'guidefixture', schemaVersion: 3, blocks: [], items: [], mods: [],
    modListComplete: true, loadedMods: [{ id: 'treeharvester', name: 'Tree Harvester', version: '1' }],
    guides: [{ mod: 'example', path: 'assets/example/guide/overview.md', text: 'example recipe' }] };
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/registry/summary' ? { ok: true, hash: snapshot.hash } : snapshot));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { agent, backend } = fixture(t);
  const config = { url: 'http://127.0.0.1:' + server.address().port };
  backend.serverModInfo = await agent._loadClientModInfo(agent.session, config);
  agent.serverMods.bind(backend);
  const client = agent.serverMods.handle({ action: 'mods' });
  assert.equal(client.guidePages, 1);
  assert.equal(client.helpers[0].id, 'tree_felling');
  backend.moddedRegistry = applyModdedRegistry({ registry: {} }, snapshot);
  delete backend.serverModInfo;
  agent.serverMods.bind(backend);
  assert.deepEqual(agent.serverMods.handle({ action: 'mods' }), client);
  assert.equal(agent.serverMods.guides.search({ query: 'example recipe' })[0].mod, 'example');
});

test('machine recipes stay discoverable but never become grid crafts; grid variants are reported once', async () => {
  const { buildAcquirePlan } = await import('../../src/legacy/core/skills/craft-planner.js');
  const { buildObtainPlan } = await import('../../src/legacy/core/skills/obtain-planner.js');
  const bot = { registry: {} };
  const input = 'demo:input', item = 'demo:output', part = 'demo:part';
  applyModdedRegistry(bot, {
    items: [input, item, part].map((name, i) => ({ id: i + 1, name })),
    craftingRecipes: [
      { id: 'demo:process', type: 'processing', station: 'mill', resultId: 2, result: item, count: 1, ingredients: [[1]] },
      { id: 'demo:grid', type: 'shapeless', resultId: 3, result: part, count: 1, ingredients: [[1, 2]] },
    ],
  });
  const provider = name => MineflayerBackend.prototype.recipes.call({ _requireBot: () => bot }, { item: name });
  assert.equal(bot.registry.recipes[2], undefined);
  assert.equal(bot.registry.recipes[3].length, 2);
  const parts = (await provider(part)).crafting;
  assert.equal(parts.length, 1);
  assert.deepEqual(parts[0].ingredients[0].choices, [input, item]);
  const craftingRecipes = (await provider(item)).crafting;
  assert.equal(craftingRecipes.length, 1);
  assert.equal(craftingRecipes[0].processing, true);
  const inventoryCounts = { [input]: 2 };
  const craft = buildAcquirePlan({ item, inventoryCounts, craftingRecipes });
  assert.ok(!craft.options.some(o => o.id === 'craft_direct'));
  const plan = await buildObtainPlan({ item, inventoryCounts, recipeProvider: provider });
  assert.equal(plan.feasible, false);
  assert.equal(plan.blockers[0].reason, 'PROCESSING_REQUIRED');
  assert.deepEqual(plan.blockers[0].stations, ['mill']);
  assert.equal(plan.steps.length, 0);
});

test('a failed first tag choice rolls back inventory, chest stock and steps before trying another material', async () => {
  const { buildObtainPlan } = await import('../../src/legacy/core/skills/obtain-planner.js');
  const materials = (...rows) => ({ crafting: [{ resultCount: 1, ingredients: rows.map(choices => ({ choices, count: 1 })) }] });
  const recipes = {
    'demo:goal': materials(['demo:expensive', 'demo:available']),
    'demo:expensive': materials(['demo:stock'], ['demo:absent']),
    'demo:available': materials(['demo:stock']),
  };
  const plan = await buildObtainPlan({ item: 'demo:goal',
    containerEntries: [{ pos: { x: 0, y: 65, z: 0 }, counts: { 'demo:stock': 1 } }],
    recipeProvider: async item => recipes[item],
  });
  assert.equal(plan.feasible, true);
  assert.deepEqual(plan.steps.map(step => step.args.item), ['demo:stock', 'demo:available', 'demo:goal']);
  assert.deepEqual(plan.blockers, []);
});
