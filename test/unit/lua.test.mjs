import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { runLua } from '../../src/core/lua.js';
import { luaBridgeAvailability } from '../../src/core/lua-availability.js';
import { registerTools } from '../../src/mcp/tools.js';
import { McAgent } from '../../src/core/agent.js';

const session = { host: '127.0.0.1', port: 25565, username: 'Bot', backend: 'mineflayer' };
const token = 'x'.repeat(40);
const config = { MC_AGENT_LUA_TOKEN: token };

test('Lua bridge resolves remote endpoints only from explicit configuration and rejects missing credentials or ambiguous runs', async () => {
  const run = { action: 'run', code: 'return 123' };
  await assert.rejects(runLua({}, run, config), { code: 'NOT_CONNECTED' });
  await assert.rejects(runLua({ session }, run, {}), (error) =>
    error.code === 'UNSUPPORTED_BY_MODE' && /MC_AGENT_LUA_TOKEN/.test(error.message) && /mc_script/.test(error.message));
  const remoteSession = { ...session, host: 'remote.test' };
  await assert.rejects(runLua({ session: remoteSession }, run, config), (error) =>
    error.code === 'UNSUPPORTED_BY_MODE' && /explicit endpoint/i.test(error.message) && /remote\.test/.test(error.message) && /lua\.url/.test(error.message));
  assert.equal(luaBridgeAvailability({ session: remoteSession }, config).code, 'REMOTE_ENDPOINT_REQUIRED');
  assert.equal(luaBridgeAvailability({ session }, {}).code, 'TOKEN_NOT_CONFIGURED');
  assert.equal(luaBridgeAvailability({ session }, { MC_AGENT_LUA_TOKEN: token, MC_AGENT_LUA_PORT: '99999' }).code, 'INVALID_PORT');
  const local = luaBridgeAvailability({ session }, config);
  assert.equal(local.available, true);
  assert.equal(local.endpoint, 'http://127.0.0.1:25595/lua');
  const viaRegistry = luaBridgeAvailability({ session: remoteSession, _serverCfg: () => ({ moddedRegistry: { url: 'http://remote.test:21170/' } }) }, config);
  assert.equal(viaRegistry.available, true);
  assert.equal(viaRegistry.endpoint, 'http://remote.test:21170/lua');
  const viaServerPort = luaBridgeAvailability({ session: remoteSession, config: { servers: { 'remote.test:25565': { lua: { port: 21200 } } } } }, config);
  assert.equal(viaServerPort.endpoint, 'http://remote.test:21200/lua');
  const viaEnv = luaBridgeAvailability({ session: remoteSession }, { ...config, MC_AGENT_LUA_URL: 'https://remote.test:24443/lua' });
  assert.equal(viaEnv.endpoint, 'https://remote.test:24443/lua');
  const viaServerToken = luaBridgeAvailability({
    session: remoteSession,
    _serverCfg: () => ({ moddedRegistry: { url: 'http://remote.test:21170' }, lua: { token } }),
  }, {});
  assert.equal(viaServerToken.available, true);
  const viaTokenEnv = luaBridgeAvailability({
    session: remoteSession,
    _serverCfg: () => ({ moddedRegistry: { url: 'http://remote.test:21170' }, lua: { tokenEnv: 'REMOTE_LUA_TOKEN' } }),
  }, { REMOTE_LUA_TOKEN: token });
  assert.equal(viaTokenEnv.available, true);
  assert.equal(luaBridgeAvailability({ session: remoteSession, _serverCfg: () => ({ moddedRegistry: { url: 'ftp://bad' } }) }, config).code, 'INVALID_ENDPOINT');
  for (const args of [{ ...run, name: 'foo' }, { action: 'run' }, { action: 'load', name: 'test' },
    { action: 'get', name: '../a' }, { action: 'other' }, { ...run, params: { value: 'x'.repeat(131072) } }]) {
    await assert.rejects(runLua({ session }, args, config), { code: 'INVALID_ARGS' });
  }
});

test('Lua uses an explicitly configured remote bridge endpoint and never sends tokens to an inferred host', async (t) => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let data = '';
    for await (const buf of req) data += buf;
    requests.push([req.url, req.headers.authorization, JSON.parse(data)]);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: 7 }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const remoteSession = { ...session, host: 'remote.test' };
  const configured = { session: remoteSession, _serverCfg: () => ({ moddedRegistry: { url: base } }) };
  const args = { action: 'run', code: 'return 7' };
  const result = await runLua(configured, args, config);
  assert.equal(result.result, 7);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], ['/lua', 'Bearer ' + token, { ...args, player: 'Bot', serverPort: '25565' }]);
  await assert.rejects(runLua({ session: remoteSession }, args, config), { code: 'UNSUPPORTED_BY_MODE' });
  assert.equal(requests.length, 1, 'unconfigured remote hosts must not receive the bearer token');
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

test('versioned Lua library survives restart, isolates servers, invalidates on mod changes and backs off', async t => {
  const { LuaLibrary } = await import('../../src/core/lua-library.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-lua-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agent = { session, serverMods: { complete: true, installed: [{ id: 'example', version: '1' }] } };
  let lib = new LuaLibrary(dir);
  let fail = false;
  const call = (action, extra = {}) => lib.handle(agent, { action, name: 'power', ...extra },
    async input => ({ ok: !fail, result: input.code }));
  const { skill } = await call('load', { code: 'return 1', description: 'machine energy' });
  assert.equal(skill.ready, false);
  assert.equal((await call('run')).skill.ready, true);
  lib = new LuaLibrary(dir);
  assert.equal((await call('search', { query: 'energy' })).skills.length, 1);
  assert.equal((await call('run')).result, 'return 1');
  await call('load', { code: 'return 2' });
  assert.equal((await call('history')).skills.length, 2);
  fail = true;
  assert.equal((await call('load', { code: 'broken' })).ok, false);
  assert.equal((await call('get')).code, 'return 2');
  fail = false;
  await call('rollback', { revision: skill.revision });
  assert.equal((await call('run')).result, 'return 1');
  agent.serverMods.installed[0].version = '2';
  assert.equal((await call('run')).ok, false);
  assert.equal((await call('verify')).skill.ready, true);
  fail = true;
  for (let i=0; i<3; i++) await call('run');
  fail = false;
  assert.equal((await call('run')).ok, false);
  agent.session = { ...session, port: 25566 };
  assert.equal((await call('search')).skills.length, 0);
  agent.session = session;
  assert.equal((await call('forget')).removed, 2);
  const trial = await call('load', { code: 'return 3', verify: true });
  assert.equal(trial.published, true);
  assert.equal(trial.result, 'return 3');
  assert.equal(trial.skill.ready, true);
  const bad = await lib.handle(agent, { action: 'load', name: 'power', code: 'return {ok=false}', verify: true },
    async input => { assert.equal(input.action, 'run'); return { ok: true, result: { ok: false } }; });
  assert.equal(bad.published, false);
  assert.equal((await call('get')).code, 'return 3');
});
