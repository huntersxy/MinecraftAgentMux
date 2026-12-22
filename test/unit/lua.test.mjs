import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { runLua } from '../../src/core/lua.js';
import { registerTools } from '../../src/mcp/tools.js';
import { McAgent } from '../../src/core/agent.js';

const session = { host: '127.0.0.1', port: 25565, username: 'Bot', backend: 'mineflayer' };
const token = 'x'.repeat(40);
const config = { MC_AGENT_LUA_TOKEN: token };

test('Lua bridge rejects remote destinations, missing credentials and ambiguous runs before connecting', async () => {
  const run = { action: 'run', code: 'return 123' };
  await assert.rejects(runLua({}, run, config), { code: 'NOT_CONNECTED' });
  await assert.rejects(runLua({ session }, run, {}), { code: 'UNSUPPORTED_BY_MODE' });
  await assert.rejects(runLua({ session: { ...session, host: 'remote.test' } }, run, config), { code: 'UNSUPPORTED_BY_MODE' });
  for (const args of [{ ...run, name: 'foo' }, { action: 'run' }, { action: 'load', name: 'test' },
    { action: 'get', name: '../a' }, { action: 'other' }, { ...run, params: { value: 'x'.repeat(131072) } }]) {
    await assert.rejects(runLua({ session }, args, config), { code: 'INVALID_ARGS' });
  }
});

test('Lua sends only declared fields and session identity, refuses redirects and discards stale responses', async (t) => {
  const agent = { session };
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let data = '';
    for await (const buf of req) data += buf;
    requests.push([req.url, req.headers.authorization, JSON.parse(data)]);
    if (requests.length === 2) res.writeHead(302, { Location: '/other' });
    if (requests.length === 3) agent.session = null;
    res.end(JSON.stringify({ ok: true, result: 4 }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const env = { ...config, MC_AGENT_LUA_PORT: server.address().port };
  const args = { action: 'run', code: 'return args.x', params: { x: 4 } };
  assert.equal((await runLua(agent, { ...args, player: 'Other', url: 'http://other' }, env)).result, 4);
  assert.deepEqual(requests[0], ['/lua', 'Bearer ' + token, { ...args, player: 'Bot', serverPort: '25565' }]);
  await assert.rejects(runLua(agent, args, env), { code: 'SERVER_UNREACHABLE' });
  await assert.rejects(runLua(agent, args, env), { code: 'CANCELLED' });
  assert.equal(requests.length, 3);
});

test('MCP exposes Lua debugging to workers, retains error trace and keeps chat/readonly profiles restricted', async () => {
  for (const toolsets of ['assistant', 'companion_worker', 'readonly', 'companion_chat']) {
    let handler;
    registerTools({ registerTool(name, meta, fn) { if (name === 'mc_lua') handler = fn; } }, {
      config: { toolsets }, logger: { info() {}, error() {} },
      dispatch: async () => ({ ok: false, error: 'agent.lua:2', trace: ['world.block'] }),
    });
    if (['readonly', 'companion_chat'].includes(toolsets)) assert.equal(handler, undefined);
    else {
      const result = await handler({ action: 'run', name: 'demo' });
      assert.equal(result.isError, true);
      assert.deepEqual(result.structuredContent.trace, ['world.block']);
    }
  }
  await assert.rejects(McAgent.prototype._dispatchInner.call({}, 'lua', { action: 'list' }), { code: 'NOT_CONNECTED' });
});
