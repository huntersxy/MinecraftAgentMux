import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createDynamicToolRuntime,
  createStaticToolRegistry,
  formatCliHelp,
  parseCliArgs,
  startApplication,
} from '../../src/app/main.ts';
import { AgentError, CODES } from '../../src/shared/errors.ts';
import type { SessionManager } from '../../src/app/session-manager.ts';
import type { ToolCallResult, ToolCallContext } from '../../src/tools/core/types.ts';

const noop = (): void => undefined;
const silentLogger = { debug: noop, info: noop, warn: noop, error: noop };

void test('parseCliArgs handles serve defaults, flags and invalid input', () => {
  assert.deepEqual(parseCliArgs([]), { command: 'serve', help: false, version: false });
  const parsed = parseCliArgs(['serve', '--host', '127.0.0.1', '--port', '0', '--quiet', '--web-root', 'src/web']);
  assert.equal(parsed.command, 'serve');
  assert.equal(parsed.host, '127.0.0.1');
  assert.equal(parsed.port, 0);
  assert.equal(parsed.quiet, true);
  assert.equal(parsed.webRoot, 'src/web');
  assert.equal(parseCliArgs(['--port=8768']).port, 8768);
  assert.equal(parseCliArgs(['--help']).help, true);
  assert.equal(parseCliArgs(['-v']).version, true);
  assert.throws(() => parseCliArgs(['--port', '99999']), (error: unknown) => error instanceof AgentError && error.code === CODES.INVALID_ARGS);
  assert.throws(() => parseCliArgs(['--bogus']), (error: unknown) => error instanceof AgentError && error.code === CODES.INVALID_ARGS);
  assert.throws(() => parseCliArgs(['unknown-command']), /Unknown command/);
  assert.ok(formatCliHelp('1.2.3').includes('--port <port>'));
});

void test('static tool registry exposes the new 21-tool surface (no legacy business tools)', () => {
  const registry = createStaticToolRegistry();
  const names = registry.list().map((definition) => definition.name);
  assert.equal(names.length, 21);
  for (const name of ['status', 'connect', 'disconnect', 'chat', 'wait', 'stop', 'look', 'move', 'use', 'attack', 'dig', 'click', 'screen', 'observe', 'inventory', 'search', 'get', 'craft', 'smelt', 'goto', 'follow']) {
    assert.ok(names.includes(name), `missing ${name}`);
  }
  for (const removed of ['assist', 'companion', 'mine', 'build', 'lua', 'idle', 'world']) {
    assert.equal(names.includes(removed), false, `legacy tool ${removed} should not be present`);
  }
});

void test('dynamic tool runtime: disconnected status, connect, not-connected errors and active dispatch', async () => {
  const calls: unknown[] = [];
  const fakeManager = {
    current: () => null as unknown,
    status: () => Promise.resolve({ ok: true, connected: false, host: null }),
    connect: (request: unknown) => {
      calls.push(request);
      return Promise.resolve({
        ok: true, connected: true, reused: false,
        identity: { serverKey: 'example.test:25565', host: 'example.test', port: 25565, dimension: 'overworld' },
        scopeKey: 'example.test:25565|overworld', mode: 'mineflayer', backend: 'mineflayer', host: 'example.test',
        port: 25565, username: 'Bot', connectedAt: new Date(0).toISOString(),
        runtime: {},
      });
    },
    disconnect: () => Promise.resolve({ ok: true, disconnected: true, wasConnected: true }),
  };
  const runtime = createDynamicToolRuntime(() => fakeManager as unknown as SessionManager);
  const ctx: ToolCallContext = { audience: 'admin' };

  const status = await runtime.invoke('mc_status', {}, ctx);
  assert.equal((status.structured as Record<string, unknown>)['connected'], false);

  await assert.rejects(runtime.invoke('mc_observe', {}, ctx), (error: unknown) => error instanceof AgentError && error.code === CODES.NOT_CONNECTED);

  const connected = await runtime.invoke('mc_connect', { host: 'example.test' }, ctx);
  const summary = connected.structured as Record<string, unknown>;
  assert.equal(summary['connected'], true);
  assert.equal(summary['scopeKey'], 'example.test:25565|overworld');
  assert.equal(JSON.stringify(summary).includes('"runtime"'), false);
  assert.equal(calls.length, 1);

  const observed: { name?: string; audience?: string } = {};
  const activeManager = {
    current: () => ({
      identity: { serverKey: 'example.test:25565', host: 'example.test', port: 25565, dimension: 'overworld' },
      scopeKey: 'example.test:25565|overworld',
      runtime: {
        invokeTool: (name: string, args: unknown, options: { audience: string }) => {
          observed.name = name;
          observed.audience = options.audience;
          const result: ToolCallResult = { content: [{ type: 'text', text: JSON.stringify(args) }], structured: { name } };
          return Promise.resolve(result);
        },
      },
    }),
    status: () => Promise.resolve({ ok: true, connected: true }),
  };
  const activeRuntime = createDynamicToolRuntime(() => activeManager as unknown as SessionManager);
  const result = await activeRuntime.invoke('mc_observe', { action: 'state' }, { audience: 'worker' });
  assert.equal(observed.name, 'observe');
  assert.equal(observed.audience, 'worker');
  assert.deepEqual(result.structured, { name: 'observe' });
});

const integrationUrl = process.env['MC_AGENT_TEST_DATABASE_URL'];
void test(
  'startApplication serves health, layer status, map scopes, the map UI and MCP initialize; close is idempotent',
  { skip: integrationUrl === undefined ? 'MC_AGENT_TEST_DATABASE_URL is not configured' : false },
  async () => {
    const url = integrationUrl;
    assert.ok(url);
    const app = await startApplication({
      host: '127.0.0.1',
      port: 0,
      handleSignals: false,
      logger: silentLogger,
      coreOptions: { connectionString: url },
    });
    try {
      assert.match(app.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      const health = await fetch(`${app.url}/healthz`);
      assert.equal(health.status, 200);
      assert.equal(((await health.json()) as Record<string, unknown>)['ok'], true);

      const layers = await fetch(`${app.url}/api/layers/status`);
      assert.equal(layers.status, 200);
      assert.equal(((await layers.json()) as Record<string, unknown>)['ok'], true);

      const scopes = await fetch(`${app.url}/api/map/scopes`);
      assert.equal(scopes.status, 200);
      assert.deepEqual(((await scopes.json()) as { scopes: unknown[] }).scopes, []);

      const ui = await fetch(`${app.url}/ui/index.html`);
      assert.equal(ui.status, 200);
      assert.match(ui.headers.get('content-type') ?? '', /text\/html/);
      assert.match(await ui.text(), /data-map-page/);

      const init = await fetch(`${app.url}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'app-main-test', version: '1.0' } } }),
      });
      assert.equal(init.status, 200);
      assert.match(await init.text(), /serverInfo/);
    } finally {
      await app.close();
      await app.close();
    }
  },
);
