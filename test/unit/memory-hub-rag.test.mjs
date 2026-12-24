import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/legacy/config.js';
import { McAgent } from '../../src/legacy/core/agent.js';
import { MemoryHub } from '../../src/legacy/core/memory/index.js';

function createMemoryTestAgent() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-agent-memhub-'));
  const cfg = loadConfig({ runDir: dir });
  const agent = new McAgent({ config: cfg });
  agent.session = { host: '127.0.0.1', port: 25565, username: 'AgentBot', mode: 'mineflayer' };
  agent.backend = {
    connected: true,
    inWorld: true,
    bot: { entity: { position: { x: 10, y: 64, z: 10 } }, game: { dimension: 'overworld' } },
  };
  return {
    agent,
    dir,
    cleanup: () => {
      agent.idle.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('MemoryHub unified RAG searches across world, chests, experience, and incidents in one query', async () => {
  const { agent, cleanup } = createMemoryTestAgent();
  try {
    const scope = { serverKey: '127.0.0.1:25565', dimension: 'overworld' };

    // 1) World memory: farm location & iron mine note
    agent.memory.remember({
      scope,
      key: 'main_farm',
      category: 'structure',
      value: { preset: 'crop_farm', origin: { x: 14, y: 64, z: 12 } },
      note: '基地东侧小麦农田，水源充足',
      pos: { x: 14, y: 64, z: 12 },
    });
    agent.memory.remember({
      scope,
      key: 'iron_cave',
      category: 'resource',
      value: { ore: 'iron_ore' },
      note: '北面山谷露头铁矿',
      pos: { x: 10, y: 58, z: -40 },
    });

    // 2) Chest memory: seeds chest near farm + distant seeds chest
    agent.skills.chestMemory.record({
      serverKey: scope.serverKey,
      dimension: scope.dimension,
      pos: { x: 15, y: 64, z: 12 },
      block: 'chest',
      title: '农田工具箱',
      items: [{ name: 'wheat_seeds', count: 32 }, { name: 'wheat', count: 18 }],
    });
    agent.skills.chestMemory.record({
      serverKey: scope.serverKey,
      dimension: scope.dimension,
      pos: { x: 220, y: 64, z: 220 },
      block: 'chest',
      title: '远方仓库',
      items: [{ name: 'wheat_seeds', count: 32 }, { name: 'wheat', count: 18 }],
    });

    // 3) Experience memory: farming lesson
    agent.experienceMemory.record({
      scope,
      task: '维护基地小麦农田',
      summary: '收割成熟小麦后立刻补种，避免踩踏耕地',
      lessons: ['收割后立即补种 wheat_seeds', '不要在耕地上跳跃'],
      tags: ['farm', 'wheat', '农田'],
      tools: ['mc_nav_action'],
    });

    // 4) Incident memory: hazard near mine
    agent.incidents.observeChat(
      { text: 'AgentBot walked into a cactus' },
      { username: 'AgentBot', scope, position: { x: 12, y: 64, z: 14 } },
    );

    // Cross-domain bilingual query for farm + wheat
    const farmSearch = await agent.dispatch('memory', {
      action: 'search',
      query: '小麦 农田 wheat_seeds',
      position: { x: 12, y: 64, z: 12 },
      limit: 10,
    });
    assert.equal(farmSearch.ok, true);
    assert.equal(farmSearch.mode, 'local_bm25');
    assert.ok(farmSearch.count >= 3, 'should match world, chests, and experience');
    const domainsFound = new Set(farmSearch.hits.map((h) => h.domain));
    assert.ok(domainsFound.has('world'));
    assert.ok(domainsFound.has('chests'));
    assert.ok(domainsFound.has('experience'));
    assert.ok(farmSearch.contextBlock.includes('1.'));

    // Spatial proximity boost: closer chest ranks above identical distant chest
    const chestOnly = await agent.dispatch('memory', {
      action: 'search',
      query: 'wheat_seeds',
      domains: ['chests'],
      position: { x: 14, y: 64, z: 12 },
    });
    assert.equal(chestOnly.hits.length, 2);
    assert.equal(chestOnly.hits[0].pos.x, 15, 'closer chest should outrank distant chest');

    // Incident domain query
    const riskSearch = await agent.dispatch('memory', {
      action: 'search',
      query: 'cactus 危险',
      domains: ['incidents'],
    });
    assert.ok(riskSearch.hits.length >= 1);
    assert.equal(riskSearch.hits[0].domain, 'incidents');

    // Unified context_pack & stats
    const pack = await agent.dispatch('memory', { action: 'context_pack', query: '小麦 农田' });
    assert.equal(pack.ok, true);
    assert.ok(pack.grouped.world.length >= 1);
    assert.ok(pack.grouped.chests.length >= 1);
    assert.ok(pack.grouped.experience.length >= 1);

    const stats = await agent.dispatch('memory', { action: 'stats' });
    assert.equal(stats.ok, true);
    assert.equal(stats.domains.world.entries, 2);
    assert.equal(stats.domains.chests.containers, 2);
    assert.equal(stats.domains.experience.entries, 1);
    assert.ok(stats.domains.incidents.hazards >= 1);
  } finally {
    cleanup();
  }
});

test('MemoryHub hybrid RAG blends remote embeddings with RRF, caches vectors on disk, and falls back gracefully', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mc-agent-memhub-vec-'));
  let embedCalls = 0;
  let failRemote = false;

  const mockFetch = async (_url, opts) => {
    if (failRemote) throw new Error('network down');
    embedCalls++;
    const body = JSON.parse(opts.body);
    const data = body.input.map((text, index) => {
      // Pure semantic alignment with ZERO lexical overlap between "种地粮食" and "crop_farm wheat"
      const isFarm = /种地|粮食|crop_farm|wheat/i.test(text);
      const isMining = /采矿|iron_ore|pickaxe/i.test(text);
      return {
        index,
        embedding: [isFarm ? 0.98 : 0.05, isMining ? 0.98 : 0.05, 0.1],
      };
    });
    return { ok: true, json: async () => ({ data }) };
  };

  try {
    const scope = { serverKey: '127.0.0.1:25565', dimension: 'overworld' };
    const hub1 = new MemoryHub({
      stateDir: dir,
      embedding: { mode: 'auto', url: 'https://embed.example/v1', model: 'test-embed' },
      fetchImpl: mockFetch,
    });
    hub1.world.remember({
      scope,
      key: 'alpha_site',
      category: 'structure',
      value: { preset: 'crop_farm', crop: 'wheat' },
      pos: { x: 20, y: 64, z: 20 },
    });
    hub1.world.remember({
      scope,
      key: 'beta_site',
      category: 'resource',
      value: { ore: 'iron_ore', tool: 'pickaxe' },
      pos: { x: -20, y: 40, z: -20 },
    });

    // Reindex persists vector cache to disk
    const reindexed = await hub1.reindex();
    assert.equal(reindexed.ok, true);
    assert.equal(reindexed.indexed, 2);
    assert.equal(existsSync(path.join(dir, 'memory-rag-index.json')), true);

    // Semantic query with zero lexical overlap hits alpha_site via vector cosine + RRF
    const semanticRes = await hub1.search({ query: '种地 粮食', scope });
    assert.equal(semanticRes.mode, 'hybrid');
    assert.equal(semanticRes.hits[0].data.key, 'alpha_site');
    assert.ok(semanticRes.hits[0].vectorScore > 0.9);

    // Reloading MemoryHub from disk reuses cached vectors without re-embedding documents
    const callsBeforeReload = embedCalls;
    const hub2 = new MemoryHub({
      stateDir: dir,
      embedding: { mode: 'auto', url: 'https://embed.example/v1', model: 'test-embed' },
      fetchImpl: mockFetch,
    });
    assert.equal(hub2.rag.stats().cachedVectors, 2);
    const reindex2 = await hub2.reindex();
    assert.equal(reindex2.indexed, 0, 'unchanged docs should hit persistent vector cache');
    assert.equal(embedCalls, callsBeforeReload);

    // Remote failure degrades cleanly to local BM25 without throwing
    failRemote = true;
    const fallbackRes = await hub2.search({ query: 'iron_ore', scope });
    assert.equal(fallbackRes.mode, 'local_bm25');
    assert.equal(fallbackRes.hits[0].data.key, 'beta_site');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
