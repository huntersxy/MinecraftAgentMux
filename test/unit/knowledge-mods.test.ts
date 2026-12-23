import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ModGuides,
  ServerMods,
  applyModdedRegistry,
  describeItem,
  fetchModdedRegistry,
  mentions,
  serverModInfo,
} from '../../src/modules/knowledge/index.ts';
import type {
  ModGuideFetch,
  ModGuideFetchInit,
  ModdedRegistryDeps,
  ModdedRegistrySnapshot,
  ServerModsPorts,
} from '../../src/modules/knowledge/index.ts';
import type {
  ClockPort,
  FileStorePort,
  HttpClientPort,
  HttpRequestInit,
  HttpResponsePort,
  IdPort,
} from '../../src/ports/platform.ts';

class MemoryFiles implements FileStorePort {
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>();

  exists(file: string): boolean {
    return this.files.has(file);
  }

  readText(file: string): string {
    const value = this.files.get(file);
    if (value === undefined) throw new Error(`ENOENT ${file}`);
    return value;
  }

  writeText(file: string, text: string): void {
    this.files.set(file, text);
  }

  rename(from: string, to: string): void {
    const value = this.files.get(from);
    if (value === undefined) throw new Error(`ENOENT ${from}`);
    this.files.delete(from);
    this.files.set(to, value);
  }

  ensureDir(dir: string): void {
    this.dirs.add(dir);
  }

  dirname(file: string): string {
    const index = file.lastIndexOf('/');
    return index > 0 ? file.slice(0, index) : '.';
  }

  join(...parts: string[]): string {
    return parts.join('/').replace(/\/+/g, '/');
  }
}

class FakeResponse implements HttpResponsePort {
  readonly ok: boolean;
  readonly status: number;
  private readonly body: string;

  constructor(status: number, body: string) {
    this.status = status;
    this.ok = status >= 200 && status < 300;
    this.body = body;
  }

  arrayBuffer(): Promise<ArrayBuffer> {
    return Promise.resolve(new TextEncoder().encode(this.body).buffer);
  }

  text(): Promise<string> {
    return Promise.resolve(this.body);
  }

  json(): Promise<unknown> {
    return Promise.resolve(JSON.parse(this.body) as unknown);
  }
}

interface RecordedRequest {
  url: string;
  init: HttpRequestInit | undefined;
}

class FakeHttp implements HttpClientPort {
  readonly requests: RecordedRequest[] = [];
  readonly routes = new Map<string, () => HttpResponsePort>();

  fetch(url: string, init?: HttpRequestInit): Promise<HttpResponsePort> {
    this.requests.push({ url, init });
    const handler = this.routes.get(url);
    return Promise.resolve(handler ? handler() : new FakeResponse(404, 'not found'));
  }
}

const fixedClock: ClockPort = {
  nowMs: () => 1_700_000_000_000,
  nowIso: () => '2026-01-01T00:00:00.000Z',
};

function sequenceIds(): IdPort {
  let next = 0;
  return {
    uuid: (): string => {
      next += 1;
      return `uuid-${next}`;
    },
  };
}

function byteStream(html: string): AsyncIterable<Uint8Array> {
  const bytes = new TextEncoder().encode(html);
  let done = false;
  return {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      return {
        next(): Promise<IteratorResult<Uint8Array>> {
          if (done) return Promise.resolve({ done: true, value: undefined });
          done = true;
          return Promise.resolve({ done: false, value: bytes });
        },
      };
    },
  };
}

const customBook = {
  mod: 'custombook',
  name: 'Custom Book',
  aliases: ['自定义手册'],
  minecraft: '1.21.1',
  root: 'https://custombook.invalid/',
  pages: [
    { title: '线圈', path: 'guide/start.md', topics: ['线圈'], text: '自定义机器 先设置线圈' },
  ],
};

void test('ModGuides searches injected books and reads curated HTTPS references with redirect:error', async () => {
  assert.equal(mentions('本服装了一键砍树吗', '一键砍树'), true);
  assert.equal(mentions('AE2 充能器', 'AE2'), true);
  assert.equal(mentions('查看农田的小麦', 'AE2'), false);

  const requests: { url: string; init: ModGuideFetchInit }[] = [];
  let mode: 'ok' | 'offline' = 'ok';
  const fetchImpl: ModGuideFetch = (url, init) => {
    requests.push({ url, init });
    if (mode === 'offline') return Promise.reject(new Error('offline'));
    return Promise.resolve({
      ok: true,
      status: 200,
      body: byteStream('<nav>noise</nav><article><script>run()</script><p>reference text</p></article>'),
      text: () => Promise.resolve(''),
    });
  };
  const guides = new ModGuides({
    minecraft: '1.21.1',
    extra: [customBook],
    pages: [{ mod: 'ae2', path: 'manual/charger.md', title: '充能器手册', text: '手摇曲柄与充能器' }],
    fetchImpl,
  });

  const custom = guides.search({ query: '线圈' });
  assert.equal(custom[0]?.mod, 'custombook');
  const local = guides.search({ mod: 'AE', query: '充能器' });
  assert.ok(local.some((page) => page.mod === 'ae2' && page.source === 'reference'));
  assert.equal(guides.books.find((book) => book.mod === 'ae2')?.name, 'Applied Energistics 2');

  const online = await guides.read({ mod: 'AE', query: '充能器', online: true });
  assert.equal(requests.length, 1);
  const firstRequest = requests[0];
  assert.ok(firstRequest);
  assert.equal(firstRequest.init.redirect, 'error');
  assert.equal(
    firstRequest.url,
    'https://guide.appliedenergistics.org/1.21.1/items-blocks-machines/charger/',
  );
  assert.equal(online.pages.find((page) => page.source === 'reference')?.onlineText, 'reference text');

  mode = 'offline';
  const offline = await guides.read({ mod: 'AE', query: '充能器', online: true });
  assert.equal(offline.pages.find((page) => page.source === 'reference')?.onlineError, 'GUIDE_UNAVAILABLE');
  assert.ok(offline.pages.some((page) => page.source === 'book'));

  const requestsBefore = requests.length;
  const blocked = await guides.read({ page: 'https://evil.invalid/arbitrary', online: true });
  assert.equal(blocked.onlineError, 'NO_CURATED_REFERENCE');
  assert.equal(requests.length, requestsBefore);

  const wrongVersion = new ModGuides({ minecraft: '1.20.1' });
  assert.equal(wrongVersion.search({ query: 'ae2:charger', automatic: true }).length, 0);
});

interface Harness {
  files: MemoryFiles;
  http: FakeHttp;
  scope: { server: string | null; version: string | null };
  make(): ServerMods;
}

function createHarness(extraGuides: readonly unknown[] = []): Harness {
  const files = new MemoryFiles();
  const http = new FakeHttp();
  const scope: { server: string | null; version: string | null } = { server: 'example.test:25565', version: '1.21.1' };
  const ids = sequenceIds();
  const ports: ServerModsPorts = { files, ids, clock: fixedClock, http };
  const make = (): ServerMods => new ServerMods({
    ports,
    stateDir: 'state',
    currentScope: () => scope.server,
    currentVersion: () => scope.version,
    logger: null,
    extraGuides,
  });
  return { files, http, scope, make };
}

void test('ServerMods runs on explicit injected ports, persists facts and scopes them to the current server', () => {
  const harness = createHarness([customBook]);
  const mods = harness.make();
  assert.equal(mods.file, 'state/server-mods.json');

  const backend: Record<string, unknown> = {
    serverModInfo: serverModInfo({
      hash: 'first',
      mods: ['ae2'],
      modListComplete: true,
      loadedMods: [{ id: 'treeharvester', name: 'Tree Harvester', version: '3' }],
      guides: [{
        mod: 'example',
        path: 'assets/example/guide/start.md',
        text: 'injected server guide about 线圈',
      }],
    }),
  };
  mods.bind(backend);
  assert.equal(backend['serverMods'], mods);
  assert.equal(mods.complete, true);
  assert.equal(mods.hash, 'first');
  assert.deepEqual(mods.installed.map((entry) => [entry.id, entry.version]), [['treeharvester', '3']]);
  assert.equal(mods.summary().guidePages, 1);
  assert.equal(mods.guides.search({ query: 'injected' }).length, 1);

  mods.observe('本服有一键砍树，按住Shift砍树', 'owner');
  assert.equal(mods.harvestHelper('example:pine_log')?.trigger, 'sneak');
  assert.equal(mods.harvestHelper('oak_log')?.trusted, true);
  assert.equal(mods.harvestHelper('copper_ore'), null);
  assert.equal(mods.facts().length, 1);
  assert.match(mods.hints('去砍树'), /一键砍树/);
  assert.doesNotMatch(mods.hints('查看农田的小麦'), /一键砍树/);

  const saved = harness.files.files.get('state/server-mods.json');
  assert.ok(saved);
  assert.doesNotMatch(saved, /Shift/);
  const savedData = JSON.parse(saved) as { version?: unknown };
  assert.equal(savedData.version, 1);
  assert.equal([...harness.files.files.keys()].some((file) => file.endsWith('.tmp')), false);

  const restored = harness.make();
  restored.bind(backend);
  assert.equal(restored.harvestHelper('example:pine_log')?.trigger, 'sneak');
  assert.equal(restored.facts().length, 1);

  harness.scope.server = 'other.test:25565';
  assert.equal(mods.facts().length, 0);
  assert.equal(mods.harvestHelper('oak_log'), null);
  harness.scope.server = 'example.test:25565';

  const remembered = mods.handle({
    action: 'remember_mod',
    mod: 'custom tree',
    capability: 'tree_felling',
    trigger: 'automatic',
  });
  assert.equal(remembered.entry.trigger, 'automatic');
  assert.equal(mods.harvestHelper('oak_log')?.trigger, 'automatic');
  const listed = mods.handle({ action: 'mods' });
  assert.equal(listed.ok, true);
  assert.equal(listed.remembered, 1);
  const forgotten = mods.handle({ action: 'forget_mod', mod: 'custom tree' });
  assert.equal(forgotten.removed, 1);

  mods.unbind();
  assert.equal(mods.installed.length, 0);
  assert.deepEqual(mods.handle({ action: 'mods' }).count, 0);
  assert.equal(mods.guides.search({ query: 'injected' }).length, 0);
  assert.ok(mods.guides.search({ query: '线圈' }).some((page) => page.mod === 'custombook'));
});

void test('ServerMods guide reads use the injected HTTP port with redirect:error', async () => {
  const harness = createHarness();
  const mods = harness.make();
  const backend: Record<string, unknown> = {
    serverModInfo: serverModInfo({ hash: 'guide', mods: ['ae2'] }),
  };
  mods.bind(backend);
  const url = 'https://guide.appliedenergistics.org/1.21.1/items-blocks-machines/charger/';
  harness.http.routes.set(url, () => new FakeResponse(200, '<article><p>reference text</p></article>'));
  const result = await mods.guides.read({ mod: 'AE', query: '充能器', online: true });
  assert.equal(result.pages.find((page) => page.source === 'reference')?.onlineText, 'reference text');
  const request = harness.http.requests.find((entry) => entry.url === url);
  assert.ok(request);
  assert.deepEqual(request.init, { method: 'GET', redirect: 'error', timeoutMs: 4500 });
});

void test('modded registry fetch/cache/apply use injected HTTP, files, ids and clock', async () => {
  const files = new MemoryFiles();
  const http = new FakeHttp();
  const deps: ModdedRegistryDeps = { http, files, clock: fixedClock, ids: sequenceIds() };
  const snapshot = {
    ok: true,
    hash: 'abc123',
    schemaVersion: 3,
    blocks: [{
      id: 9001,
      name: 'demo:crate',
      displayName: 'Demo Crate',
      zhName: '演示箱',
      minStateId: 80000,
      maxStateId: 80001,
      defaultState: 80000,
      hardness: 2,
      material: 'mineable/axe',
      dropItemId: 9501,
      stateIds: [80000, 80001],
      transparent: false,
      diggable: true,
    }],
    items: [
      { id: 9501, name: 'demo:crate' },
      { id: 9502, name: 'demo:stew', food: { nutrition: 6, saturation: 2 } },
      { id: 9503, name: 'demo:pick', tool: { kind: 'pickaxe', speed: 8, attackBonus: 1 } },
      { id: 9504, name: 'demo:plate', armor: { slot: 'chest', defense: 6, toughness: 2 } },
    ],
    entities: [{ id: 700, name: 'demo:goblin', hostile: true, category: 'monster' }],
    craftingRecipes: [
      { id: 'demo:grid', type: 'shapeless', resultId: 9503, result: 'demo:pick', count: 1, ingredients: [[9501, 9502]] },
      { id: 'demo:smelt', type: 'processing', station: 'demo:kiln', resultId: 9502, result: 'demo:stew', count: 1, ingredients: [[9501]] },
    ],
    smeltingRecipes: [{ output: 'demo:stew', inputs: ['demo:crate'], station: 'demo:kiln' }],
    tags: { 'minecraft:planks': ['demo:planks'], 'minecraft:logs': ['demo:log'] },
    mods: ['demo'],
    modListComplete: true,
    loadedMods: [{ id: 'demo', name: 'Demo', version: '1.0.0' }],
    guides: [{ mod: 'demo', path: 'guide.md', text: 'demo guide' }],
  };
  const base = 'http://127.0.0.1:25595';
  http.routes.set(`${base}/registry/summary`, () => new FakeResponse(200, JSON.stringify({ ok: true, hash: snapshot.hash })));
  http.routes.set(`${base}/registry/snapshot`, () => new FakeResponse(200, JSON.stringify(snapshot)));

  const first = await fetchModdedRegistry({ host: '127.0.0.1', registryPort: 25595, cacheDir: 'cache', deps });
  assert.equal(first.source, 'http');
  assert.equal(first.fromCache, false);
  assert.equal(first.hash, 'abc123');
  assert.equal(first.url, base);
  assert.equal(first.snapshot?.['hash'], 'abc123');
  assert.deepEqual(http.requests[0]?.init?.headers, { Accept: 'application/json', 'Accept-Encoding': 'gzip' });
  assert.equal(http.requests.filter((entry) => entry.url.endsWith('/registry/snapshot')).length, 1);
  assert.equal(files.files.has('cache/registries/abc123.json'), true);
  assert.equal([...files.files.keys()].some((file) => file.endsWith('.tmp')), false);

  const second = await fetchModdedRegistry({ host: '127.0.0.1', registryPort: 25595, cacheDir: 'cache', deps });
  assert.equal(second.source, 'cache');
  assert.equal(second.fromCache, true);
  assert.equal(http.requests.filter((entry) => entry.url.endsWith('/registry/snapshot')).length, 1);

  files.files.set('local-snapshot.json', JSON.stringify({ hash: 'localhash', blocks: [], items: [] }));
  const local = await fetchModdedRegistry({
    registryUrl: 'http://empty.invalid',
    snapshotFile: 'local-snapshot.json',
    deps,
  });
  assert.equal(local.source, 'file');
  assert.equal(local.hash, 'localhash');
  assert.equal(local.fromCache, true);

  const info = serverModInfo(snapshot);
  assert.equal(info.summary.modListComplete, true);
  assert.equal(info.loadedMods.length, 1);
  assert.equal(info.guides.length, 1);

  const registry: Record<string, unknown> = {};
  const bot: Record<string, unknown> = { registry };
  const injected = second.snapshot;
  assert.ok(injected);
  assert.equal(applyModdedRegistry({}, injected), null);
  const handle = applyModdedRegistry(bot, injected, { source: second.source, fromCache: true });
  assert.ok(handle);
  assert.equal(bot['_moddedRegistry'], handle);
  assert.deepEqual(handle.summary.counts, {
    mods: 1,
    loadedMods: 1,
    guides: 1,
    blocks: 1,
    blockStates: 2,
    items: 4,
    entities: 1,
    craftingRecipes: 1,
    smeltingRecipes: 1,
  });
  assert.equal(handle.summary.source, 'cache');
  assert.equal(handle.summary.fromCache, true);
  assert.equal(handle.summary.hash, 'abc123');
  assert.equal(handle.foods['demo:stew'], 10);
  assert.equal(handle.foods['stew'], 10);
  assert.equal(handle.tools['demo:pick']?.kind, 'pickaxe');
  assert.equal(handle.tools['pick']?.score, 68);
  assert.deepEqual(handle.armor['demo:plate'], { slot: 'chest', defense: 6, toughness: 2, score: 70 });
  assert.deepEqual(handle.armor['plate'], handle.armor['demo:plate']);
  assert.equal(handle.hostiles.has('demo:goblin'), true);
  assert.ok(handle.logs.includes('demo:log'));
  assert.ok(handle.planks.includes('demo:planks'));
  assert.equal(handle.tags['minecraft:planks']?.[0], 'demo:planks');
  assert.equal(handle.blocks['demo:crate']?.zhName, '演示箱');
  assert.equal(handle.recipesByResult['demo:pick']?.[0]?.ingredients[0]?.choices[0], 'demo:crate');
  const stewRecipes = handle.recipesByResult['demo:stew'];
  assert.ok(stewRecipes);
  const stewRecipe = stewRecipes[0];
  assert.ok(stewRecipe);
  assert.equal(stewRecipe.processing, true);
  assert.equal(stewRecipe.station, 'demo:kiln');
  assert.equal(handle.smeltingByOutput['demo:stew']?.[0]?.station, 'demo:kiln');
  assert.equal(handle.smeltingByOutput['stew']?.[0]?.inputs[0], 'demo:crate');

  const blocks = registry['blocks'] as Record<string, Record<string, unknown>>;
  const stateBlocks = registry['blocksByStateId'] as Record<string, Record<string, unknown>>;
  const items = registry['items'] as Record<string, Record<string, unknown>>;
  const itemsByName = registry['itemsByName'] as Record<string, Record<string, unknown>>;
  const grids = registry['recipes'] as Record<string, unknown[]>;
  assert.equal(blocks['9001']?.['name'], 'demo:crate');
  assert.equal(stateBlocks['80000'], blocks['9001']);
  assert.equal(stateBlocks['80001'], blocks['9001']);
  assert.equal(items['9501']?.['name'], 'demo:crate');
  assert.equal(itemsByName['demo:crate']?.['name'], 'demo:crate');
  assert.equal(itemsByName['crate']?.['name'], 'demo:crate');
  assert.equal(handle.shortAliases['crate'], 'demo:crate');
  assert.equal(grids['9503']?.length, 2);
  assert.equal(grids['9502'], undefined);

  const found = handle.search({ query: 'demo', kind: 'recipes', mod: 'demo' });
  assert.equal(found.craftingRecipes?.length, 2);
  assert.equal(found.smeltingRecipes?.length, 1);
  assert.equal(handle.search({ query: 'stew', kind: 'items' }).items?.length, 1);
  assert.equal(handle.search({ kind: 'blocks', mod: 'demo' }).blocks?.length, 1);
  assert.equal(handle.search({ kind: 'entities', mod: 'demo' }).entities?.length, 1);

  assert.equal(describeItem('demo:crate').zhName, '演示箱');
  const snapshotProbe: ModdedRegistrySnapshot = injected;
  assert.equal(snapshotProbe['hash'], 'abc123');
});
