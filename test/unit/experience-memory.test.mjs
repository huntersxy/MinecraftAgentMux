import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';

import { ExperienceMemory } from '../../src/legacy/core/experience-memory.js';
import { McAgent } from '../../src/legacy/core/agent.js';
import { loadConfig } from '../../src/legacy/config.js';

const SCOPE = { serverKey: '127.0.0.1:25565', dimension: 'overworld' };

function makeDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'mcagent-experience-'));
}

test('experience memory stores local RAG entries, refines duplicates, and retrieves relevant lessons', async () => {
  const dir = makeDir();
  try {
    const file = path.join(dir, 'experience-memory.json');
    const memory = new ExperienceMemory(file, { embedding: { mode: 'local' } });

    const first = memory.record({
      scope: SCOPE,
      task: '回基地维护农田并补种小麦',
      summary: '补种了 41 块空耕地的小麦，原有 2 株没动，水源完好。',
      lessons: ['先检查水渠是否被堵', '收割成熟作物后再补种同种作物'],
      tags: ['农田', '小麦'],
      tools: ['mine', 'inventory'],
      outcome: 'completed',
      status: 'completed',
      directiveId: 5,
    });
    assert.equal(first.ok, true);
    assert.equal(first.embedding, 'local');
    assert.equal(first.entry.hasEmbedding, false);

    const second = memory.record({
      scope: SCOPE,
      task: '回基地维护农田并补种小麦',
      summary: '第二次维护：先收了成熟小麦再补齐 12 块空地。',
      lessons: ['补种前先确认背包种子数量'],
      tags: ['补种'],
      outcome: 'completed',
    });
    assert.equal(second.entry.id, first.entry.id, 'same task in the same scope refines one reusable entry');
    assert.equal(second.entry.attempts, 2);
    assert.equal(memory.list({ allScopes: true }).count, 1);
    assert.ok(second.entry.lessons.includes('先检查水渠是否被堵'));
    assert.ok(second.entry.lessons.includes('补种前先确认背包种子数量'));

    memory.record({
      scope: SCOPE,
      task: '去矿洞挖铁矿石',
      summary: '沿着已探明矿道挖到 12 块铁矿石，避开岩浆。',
      lessons: ['进矿洞先带火把和石镐'],
      tags: ['铁矿', '矿洞'],
      outcome: 'completed',
    });

    const result = await memory.search({ scope: SCOPE, query: '农田的小麦为什么没长好，怎么补种', limit: 5 });
    assert.equal(result.ok, true);
    assert.equal(result.retrieval, 'local_lexical');
    assert.ok(result.count >= 1);
    assert.match(result.experiences[0].task, /农田/);
    assert.ok(result.experiences[0].lessons.includes('先检查水渠是否被堵'));
    assert.ok(result.experiences[0].reuseCount >= 1);
    assert.equal(Object.hasOwn(result.experiences[0], 'embedding'), false);

    const otherServer = await memory.search({ scope: { serverKey: 'other:25565', dimension: 'overworld' }, query: '农田 补种' });
    assert.equal(otherServer.count, 0, 'experience retrieval is isolated per server');

    const stats = memory.summary();
    assert.equal(stats.entries, 2);
    assert.equal(stats.embedding.remote, false);
    assert.equal(stats.embedding.mode, 'local');

    const listed = memory.list({ scope: SCOPE, limit: 1 });
    assert.equal(listed.count, 1);
    const forgot = memory.forget({ id: first.entry.id });
    assert.equal(forgot.removed, 1);
    assert.equal(memory.list({ allScopes: true }).count, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('experience memory hybrid retrieval uses remote OpenAI-compatible embeddings and falls back on failure', async () => {
  const dir = makeDir();
  try {
    const calls = [];
    const vectorFor = (text) => {
      const value = String(text || '');
      if (/(农田|小麦|作物|庄稼|长势)/.test(value)) return [1, 0, 0];
      if (/(矿|铁|挖)/.test(value)) return [0, 1, 0];
      return [0, 0, 1];
    };
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body, headers: init.headers });
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            data: body.input.map((text, index) => ({ index, embedding: vectorFor(text) })),
          };
        },
      };
    };
    const file = path.join(dir, 'experience-memory.json');
    const memory = new ExperienceMemory(file, {
      embedding: {
        mode: 'auto',
        url: 'http://embeddings.local/v1',
        model: 'test-embedding-model',
        apiKey: 'secret-key',
        timeoutMs: 2000,
      },
      fetchImpl,
    });

    memory.record({
      scope: SCOPE,
      task: '回基地维护农田并补种小麦',
      summary: '补种了 41 块空耕地的小麦，水源完好。',
      lessons: ['补种前检查水渠'],
      tags: ['农田'],
    });
    memory.record({
      scope: SCOPE,
      task: '去矿洞挖铁矿石',
      summary: '挖到 12 块铁矿石，避开岩浆。',
      lessons: ['带火把'],
      tags: ['铁矿'],
    });
    await memory.flush();
    assert.equal(memory.summary().embedded, 2);
    assert.equal(calls[0].url, 'http://embeddings.local/v1/embeddings');
    assert.equal(calls[0].body.model, 'test-embedding-model');
    assert.equal(calls[0].headers.Authorization, 'Bearer secret-key');

    // No lexical overlap with the farm entry, but semantic embedding matches it.
    const semantic = await memory.search({ scope: SCOPE, query: '庄稼长势', limit: 5 });
    assert.equal(semantic.retrieval, 'hybrid_local_lexical+remote_embedding');
    assert.ok(semantic.count >= 1);
    assert.match(semantic.experiences[0].task, /农田/);
    assert.ok(semantic.experiences[0].semanticScore > 0.9);

    // Remote failure must not block local recording or retrieval.
    const offlineFile = path.join(dir, 'offline-experience.json');
    const offline = new ExperienceMemory(offlineFile, {
      embedding: { mode: 'remote', url: 'http://offline.local/v1/embeddings', timeoutMs: 500 },
      fetchImpl: async () => { throw new Error('network down'); },
    });
    offline.record({
      scope: SCOPE,
      task: '修复被拆掉的农田',
      summary: '重新放置了泥土并补种小麦。',
      lessons: ['先确认没有玩家在附近拆田'],
    });
    await offline.flush();
    assert.equal(offline.summary().entries, 1);
    assert.equal(offline.summary().embedded, 0);
    const fallback = await offline.search({ scope: SCOPE, query: '农田被拆了怎么修' });
    assert.equal(fallback.retrieval, 'local_lexical');
    assert.match(fallback.experiences[0].task, /农田/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('experience handler supports manual remember/search/list/stats/forget', async () => {
  const dir = makeDir();
  try {
    const memory = new ExperienceMemory(path.join(dir, 'experience-memory.json'), { embedding: { mode: 'local' } });
    const remembered = await memory.handle({
      action: 'remember_experience',
      task: '修复被苦力怕炸坏的农田水渠',
      summary: '先用圆石补上缺口，再引水，最后补种小麦。',
      lessons: ['修完水渠再补种，避免种子被冲走'],
      tags: ['农田', '水渠', '苦力怕'],
      tools: ['build', 'inventory'],
      outcome: 'completed',
    }, SCOPE);
    assert.equal(remembered.ok, true);
    assert.equal(remembered.entry.source, 'manual');

    const search = await memory.handle({ action: 'search_experiences', query: '农田水渠坏了' }, SCOPE);
    assert.equal(search.count, 1);
    assert.match(search.experiences[0].task, /水渠/);
    assert.ok(search.experiences[0].lessons.includes('修完水渠再补种，避免种子被冲走'));
    const stats = await memory.handle({ action: 'experience_stats' }, SCOPE);
    assert.equal(stats.entries, 1);
    assert.equal(stats.embedding.remote, false);
    const listed = await memory.handle({ action: 'experiences', limit: 5 }, SCOPE);
    assert.equal(listed.count, 1);
    const forgot = await memory.handle({ action: 'forget_experience', id: remembered.entry.id }, SCOPE);
    assert.equal(forgot.removed, 1);
    assert.equal(memory.summary().entries, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agent memory dispatch routes experience actions and exposes memory summary', async () => {
  const dir = makeDir();
  try {
    const config = loadConfig({
      runDir: dir,
      toolsets: 'all',
      memory: { embedding: { mode: 'local' } },
    });
    const agent = new McAgent({ config });
    try {
      const remembered = await agent.dispatch('memory', {
        action: 'remember_experience',
        task: '把农田的成熟小麦收了再补种',
        summary: '先收成熟作物再补种，水渠保持畅通。',
        lessons: ['先检查水渠', '收了再种'],
        tags: ['农田'],
      });
      assert.equal(remembered.ok, true);
      const found = await agent.dispatch('memory', { action: 'search_experiences', query: '农田补种' });
      assert.equal(found.count, 1);
      assert.match(found.experiences[0].task, /农田/);
      const status = await agent.status();
      assert.equal(status.experienceMemory.entries, 1);
      assert.equal(status.experienceMemory.embedding.mode, 'local');
    } finally {
      agent.companion.shutdown();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
