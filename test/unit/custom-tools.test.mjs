import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { loadConfig } from '../../src/legacy/config.js';
import { McAgent } from '../../src/legacy/core/agent.js';
import { Logger } from '../../src/legacy/core/logger.js';
import { runHttpServer } from '../../src/legacy/mcp/server.js';

function createTempAgent() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-custom-'));
  const config = loadConfig({
    runDir: dir,
    logsDir: path.join(dir, 'logs'),
    stateDir: path.join(dir, 'state'),
    screenshotsDir: path.join(dir, 'shots'),
    http: { host: '127.0.0.1', port: 0 },
  });
  const logger = new Logger({ file: path.join(dir, 'logs', 'test.log'), level: 'error' });
  const agent = new McAgent({ config, logger });
  agent.backend = {
    name: 'mineflayer',
    connected: true,
    inWorld: true,
    capabilities: () => ({ state: true, chat: true }),
    state: () => ({ inWorld: true, connected: true, health: 20, food: 20, position: { x: 1, y: 64, z: 2 } }),
    chat: async ({ message }) => ({ ok: true, sent: message }),
  };
  agent.session = { host: '127.0.0.1', port: 25565, mode: 'mineflayer', backend: 'mineflayer' };
  return { agent, config, logger, dir };
}

test('mc_custom_tool supports syntax & step validation, rich paramsSchema, sequence composition, concurrent execution, recursion guard, mc_assist, and import/export', async () => {
  const { agent, dir } = createTempAgent();
  try {
    // 1) Syntax error and disallowed sequence tool rejected at register time
    await assert.rejects(
      () => agent.dispatch('custom_tool', { action: 'register', name: 'bad_js', kind: 'script', code: 'const x = ;' }),
      /syntax error/i,
    );
    await assert.rejects(
      () => agent.dispatch('custom_tool', {
        action: 'register',
        name: 'bad_seq',
        kind: 'sequence',
        steps: [{ tool: 'nonexistent_tool_xyz' }],
      }),
      /unsupported or disallowed/i,
    );

    // 2) Script custom tool with paramsSchema (required + number coercion + min/max + enum + default)
    const reg = await agent.dispatch('custom_tool', {
      action: 'register',
      name: 'greet_count',
      title: 'Greet Count',
      kind: 'script',
      tags: ['demo'],
      paramsSchema: {
        target: { type: 'string', required: true },
        times: { type: 'number', default: 2, min: 1, max: 10 },
        style: { type: 'string', default: 'casual', enum: ['casual', 'formal'] },
      },
      code: 'return { target: args.target, doubled: args.times * 2, style: args.style };',
    });
    assert.equal(reg.ok, true);

    await assert.rejects(
      () => agent.dispatch('custom_tool', { action: 'run', name: 'greet_count', params: {} }),
      /requires parameter "target"/,
    );
    await assert.rejects(
      () => agent.dispatch('custom_tool', { action: 'run', name: 'greet_count', params: { target: 'Alex', times: 99 } }),
      /must be <= 10/,
    );
    await assert.rejects(
      () => agent.dispatch('custom_tool', { action: 'run', name: 'greet_count', params: { target: 'Alex', style: 'pirate' } }),
      /must be one of/,
    );

    const ran = await agent.dispatch('custom_tool', {
      action: 'run',
      name: 'greet_count',
      params: { target: 'Alex', times: '3', style: 'formal' },
    });
    assert.equal(ran.ok, true);
    assert.deepEqual(ran.result, { target: 'Alex', doubled: 6, style: 'formal' });

    // 3) Sequence custom tool with $params.* interpolation + custom:* composition
    await agent.dispatch('custom_tool', {
      action: 'register',
      name: 'say_seq',
      kind: 'sequence',
      defaultArgs: { prefix: 'Hello' },
      paramsSchema: { who: { type: 'string', required: true } },
      steps: [
        { id: 'greet', tool: 'custom:greet_count', args: { target: '$params.who', times: 2 } },
        { id: 'say', tool: 'chat', args: { message: '$params.prefix $params.who ($steps.greet.result.doubled)' } },
      ],
    });
    const val = await agent.dispatch('custom_tool', {
      action: 'validate',
      name: 'say_seq',
      params: { who: 'World' },
    });
    assert.equal(val.ok, true);
    assert.equal(val.preview.steps[0].tool, 'custom:greet_count');
    assert.equal(val.preview.steps[1].args.message, 'Hello World ($steps.greet.result.doubled)');

    const seqRun = await agent.dispatch('custom_tool', {
      action: 'run',
      name: 'say_seq',
      params: { who: 'Steve' },
    });
    assert.equal(seqRun.ok, true);
    assert.equal(seqRun.results[0].result.result.doubled, 4);
    assert.equal(seqRun.results[1].result.sent, 'Hello Steve (4)');

    // 4) Disable / Enable + validate warning when sequence references disabled custom tool
    await agent.dispatch('custom_tool', { action: 'disable', name: 'greet_count' });
    await assert.rejects(
      () => agent.dispatch('custom_tool', { action: 'run', name: 'greet_count', params: { target: 'A' } }),
      /disabled/i,
    );
    const valWarn = await agent.dispatch('custom_tool', {
      action: 'validate',
      name: 'say_seq',
      params: { who: 'World' },
    });
    assert.equal(valWarn.ok, true);
    assert.ok(valWarn.warnings?.some((w) => /disabled/i.test(w)));
    await agent.dispatch('custom_tool', { action: 'enable', name: 'greet_count' });

    // 5) Cross-tool composition, concurrent Promise.all execution (AsyncLocalStorage isolation) & circular recursion guard
    await agent.dispatch('custom_tool', {
      action: 'register',
      name: 'outer_tool',
      kind: 'script',
      code: 'const [a, b] = await Promise.all([mc.runCustom("greet_count", { target: "Bob", times: 4 }), mc.runCustom("greet_count", { target: "Eve", times: 5 })]); return { a: a.result, b: b.result };',
    });
    const composed = await agent.dispatch('custom_tool', { action: 'run', name: 'outer_tool' });
    assert.equal(composed.ok, true);
    assert.deepEqual(composed.result, {
      a: { target: 'Bob', doubled: 8, style: 'casual' },
      b: { target: 'Eve', doubled: 10, style: 'casual' },
    });

    await agent.dispatch('custom_tool', {
      action: 'register',
      name: 'self_loop',
      kind: 'script',
      code: 'return await mc.runCustom("self_loop", {});',
    });
    const loopRes = await agent.dispatch('custom_tool', { action: 'run', name: 'self_loop' });
    assert.equal(loopRes.ok, false);
    assert.match(loopRes.error?.message || '', /Circular custom tool invocation/i);

    await agent.dispatch('custom_tool', {
      action: 'register',
      name: 'seq_loop',
      kind: 'sequence',
      steps: [{ id: 's0', tool: 'custom:seq_loop' }],
    });
    const seqLoopRes = await agent.dispatch('custom_tool', { action: 'run', name: 'seq_loop' });
    assert.equal(seqLoopRes.ok, false);
    assert.match(seqLoopRes.failedStep?.error?.message || '', /Circular custom tool invocation/i);

    // 6) mc_assist integration via task -> custom_tool
    const assistList = await agent.dispatch('assist', {
      command: 'task',
      action: 'custom_tool',
      subAction: 'list',
      tag: 'demo',
    });
    assert.equal(assistList.ok, true);
    assert.equal(assistList.delegatedTool, 'custom_tool');
    assert.equal(assistList.result.count, 1);

    // 7) Export & Import
    const exported = await agent.dispatch('custom_tool', { action: 'export', names: ['greet_count', 'say_seq'] });
    assert.equal(exported.count, 2);

    const impSkip = await agent.dispatch('custom_tool', { action: 'import', payload: exported, overwrite: false });
    assert.equal(impSkip.imported.length, 0);
    assert.equal(impSkip.skipped.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP custom-tools endpoints support draft validate, GET filters, GET/:name, PATCH, run, export, import, DELETE, and clean close', async () => {
  const { agent, config, logger, dir } = createTempAgent();
  const srv = await runHttpServer({ agent, config, logger });
  const base = `http://127.0.0.1:${srv.httpServer.address().port}`;
  try {
    // Draft validation before saving
    const draftOk = await fetch(`${base}/api/custom-tools/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'script', code: 'return { draft: true };' }),
    }).then((r) => r.json());
    assert.equal(draftOk.ok, true);
    assert.equal(draftOk.result.syntaxOk, true);

    const draftBad = await fetch(`${base}/api/custom-tools/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'script', code: 'const =' }),
    }).then((r) => r.json());
    assert.equal(draftBad.ok, false);

    // Create
    const createRes = await fetch(`${base}/api/custom-tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'ping_me',
        title: 'Ping Tool',
        tags: ['net'],
        kind: 'script',
        paramsSchema: { msg: { type: 'string', default: 'hi' } },
        code: 'return { pong: args.msg };',
      }),
    }).then((r) => r.json());
    assert.equal(createRes.ok, true);

    // GET list with filters
    const listRes = await fetch(`${base}/api/custom-tools?kind=script&search=ping&enabled=true`).then((r) => r.json());
    assert.equal(listRes.ok, true);
    assert.equal(listRes.result.count, 1);

    // GET/:name
    const getOne = await fetch(`${base}/api/custom-tools/ping_me`).then((r) => r.json());
    assert.equal(getOne.ok, true);
    assert.equal(getOne.result.tool.name, 'ping_me');

    // Run with params
    const runRes = await fetch(`${base}/api/custom-tools/ping_me/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg: 'hello' }),
    }).then((r) => r.json());
    assert.equal(runRes.ok, true);
    assert.deepEqual(runRes.result.result, { pong: 'hello' });

    // PATCH
    const patchRes = await fetch(`${base}/api/custom-tools/ping_me`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }).then((r) => r.json());
    assert.equal(patchRes.ok, true);
    assert.equal(patchRes.result.tool.enabled, false);

    // Validate saved tool
    const valRes = await fetch(`${base}/api/custom-tools/ping_me/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    assert.equal(valRes.ok, true);
    assert.equal(valRes.result.syntaxOk, true);

    // Export & Import
    const expRes = await fetch(`${base}/api/custom-tools/export?names=ping_me`).then((r) => r.json());
    assert.equal(expRes.ok, true);
    assert.equal(expRes.result.count, 1);

    const impRes = await fetch(`${base}/api/custom-tools/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(expRes.result),
    }).then((r) => r.json());
    assert.equal(impRes.ok, true);
    assert.deepEqual(impRes.result.imported, ['ping_me']);

    // DELETE
    const delRes = await fetch(`${base}/api/custom-tools/ping_me`, { method: 'DELETE' }).then((r) => r.json());
    assert.equal(delRes.ok, true);
    assert.equal(delRes.result.deleted, true);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
