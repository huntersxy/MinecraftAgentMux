import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Vec3 from 'vec3';
import net from 'node:net';
import { loadConfig, serverConfigFor } from '../../src/legacy/config.js';
import { McAgent } from '../../src/legacy/core/agent.js';
import { runHttpServer } from '../../src/legacy/mcp/server.js';
import { parseHostPort } from '../../src/legacy/core/util.js';
import { MineflayerBackend } from '../../src/legacy/backends/mineflayer.js';
import { HeadlessMcBackend } from '../../src/legacy/backends/headlessmc.js';
import { ClientBridgeClient } from '../../src/legacy/core/client-bridge.js';

const logger = { info() {}, warn() {}, debug() {}, error() {} };

function fixture(t, config = {}) {
  const runDir = mkdtempSync(path.join(os.tmpdir(), 'mcagent-connections-'));
  const serversConfigFile = path.join(runDir, 'servers.json');
  writeFileSync(serversConfigFile, JSON.stringify(config));
  const agent = new McAgent({ config: loadConfig({
    runDir, serversConfigFile, cacheFile: null, http: { host: '127.0.0.1', port: 0 },
    headlessmc: { mcVersion: '1.21.1' }, defaults: { mode: 'auto', version: null, auth: 'offline' },
  }), logger });
  t.after(async () => {
    await agent.shutdown();
    rmSync(runDir, { recursive: true, force: true });
  });
  return agent;
}

function simulatedSession(agent, mode = 'mineflayer') {
  const backend = mode === 'headlessmc' ? mode : 'mineflayer';
  const stats = { joins: 0, leaves: 0 };
  agent._route = async () => ({
    decision: { mode, backend, adapter: mode.startsWith('adapted:') ? mode.slice(8) : null },
    probe: { clientVersion: { version: '1.21.1' } },
  });
  agent._makeBackend = () => {
    const b = Object.assign(new EventEmitter(), {
      name: backend, connected: false, inWorld: false, instance: '1', bot: { entity: {} },
      capabilities: () => ({ state: true, observe: true }),
      async connect() {
        stats.joins++;
        await new Promise((resolve) => setImmediate(resolve));
        b.connected = b.inWorld = true;
        return { state: b.state() };
      },
      state: () => ({ inWorld: b.inWorld, connected: b.connected, health: 20 }),
      observe: (args) => ({ radius: args.radius }),
      disconnect: async () => {
        stats.leaves++;
        b.connected = b.inWorld = false;
        return { disconnected: true, backend };
      },
    });
    return b;
  };
  return stats;
}

test('configuration preserves nested defaults, paths and bracketed IPv6 server overrides', (t) => {
  const { config } = fixture(t, {
    headlessmc: { env: { FOO: '1' }, baritone: { install: false } },
    navigation: { guard: { stuckMs: 9999 } },
    servers: { '[::1]:25570': { username: 'Loopback' } },
  });
  assert.equal(config.headlessmc.env.FOO, '1');
  assert.ok(config.headlessmc.env.HMC_FILES_MC);
  assert.equal(config.headlessmc.baritone.install, false);
  assert.ok(config.headlessmc.baritone.jar);
  assert.ok(config.headlessmc.profile);
  assert.equal(config.navigation.guard.stuckMs, 9999);
  assert.ok(config.navigation.guard.damageWindowMs);
  assert.equal(serverConfigFor(config, '::1', 25570).username, 'Loopback');
  assert.equal(config.stateDir, path.join(config.runDir, 'state'));
});

test('keepAliveTimeoutMs follows call > server > defaults precedence and rejects invalid values', (t) => {
  const agent = fixture(t, {
    defaults: { keepAliveTimeoutMs: 120000 },
    servers: {
      'long.example:25565': { keepAliveTimeoutMs: 180000 },
      'bad.example:25565': { keepAliveTimeoutMs: 500 },
    },
  });
  assert.equal(agent._requested({ host: 'other.example', port: 25565 }).keepAliveTimeoutMs, 120000);
  assert.equal(agent._requested({ host: 'long.example', port: 25565 }).keepAliveTimeoutMs, 180000);
  assert.equal(agent._requested({ host: 'long.example', port: 25565, args: { keepAliveTimeoutMs: 0 } }).keepAliveTimeoutMs, 0);
  assert.throws(() => agent._requested({ host: 'bad.example', port: 25565 }), { code: 'INVALID_ARGS' });
});

test('invalid or contradictory addresses do not fall back to another port or evict a session', async (t) => {
  const agent = fixture(t);
  const stats = simulatedSession(agent);
  const result = await agent.connect({ host: 'minecraft://EXAMPLE.test:25573/path' });
  assert.equal(result.host, 'example.test');
  assert.equal(result.port, 25573);
  for (const input of ['bad:0', 'bad:65536', 'bad:1e3', ':8080', 'bad:', '[::1]:abc', 'one:two:3', 'bad name', '  ']) {
    assert.equal(parseHostPort(input), null);
    await assert.rejects(agent.connect({ hostPort: input }), { code: 'INVALID_ARGS' });
  }
  await assert.rejects(agent.connect({ host: 'host:25570', port: 25571 }), { code: 'INVALID_ARGS' });
  await assert.rejects(agent.connect({ host: 'host', hostPort: 'other:25570' }), { code: 'INVALID_ARGS' });
  agent._route = async () => ({ decision: { error: { code: 'SERVER_UNREACHABLE', message: 'offline' } } });
  await assert.rejects(agent.connect({ host: 'other' }), { code: 'SERVER_UNREACHABLE' });
  assert.equal(stats.leaves, 0);
  assert.equal((await agent.status()).connected, true);
  await agent.connect({ host: 'example.test', port: 25573 });
  assert.equal(agent.lastConnectError, null);
});

for (const mode of ['mineflayer', 'adapted:minecraftagentmux-compat', 'headlessmc']) {
  test(`${mode}: concurrent connect calls reuse one world and honor forced reconnect`, async (t) => {
    const agent = fixture(t);
    const stats = simulatedSession(agent, mode);
    const args = { mode, username: 'Example', hostPort: '[::1]:25566' };
    if (mode === 'headlessmc') args.clientMods = ['test.jar'];
    const [a, b] = await Promise.all([
      agent.dispatch('mc_connect', args),
      agent.connect({ ...args, mode: mode.startsWith('adapted:') ? 'adapted:mcagent-compat' : mode, host: '::1' }),
    ]);
    assert.equal(stats.joins, 1);
    assert.equal(a.reused, false);
    assert.equal(b.reused, true);
    assert.equal(a.session, b.session);
    assert.deepEqual(a.processModel, b.processModel);
    assert.equal(b.state.inWorld, true);
    assert.equal((await agent.dispatch('mc_observe', { blockRadius: 12 })).radius, 12);
    await agent.connect({ ...args, reconnect: true });
    assert.deepEqual(stats, { joins: 2, leaves: 1 });
    agent.backend.inWorld = agent.backend.connected = false;
    agent.backend.emit('disconnected', { reason: 'test' });
    assert.equal((await agent.dispatch('mc_status')).connected, false);
    assert.equal((await agent.status()).inWorld, false);
    await agent.dispatch('mc_disconnect');
    const disconnectEvents = agent.events.poll({ types: ['disconnected'] }).events;
    assert.equal(disconnectEvents.length, 2);
    const intentionalFlags = disconnectEvents.map((event) => event.data.intentional === true);
    assert.deepEqual(intentionalFlags.sort(), [false, true], `backend drops are unexpected; caller-requested disconnects are intentional: ${JSON.stringify(disconnectEvents)}`);
  });
}

test('explicit auth/version changes prevent reusing the wrong session; stale status cannot resurrect it', async (t) => {
  const agent = fixture(t);
  const stats = simulatedSession(agent);
  const args = { host: 'test', username: 'test' };
  await agent.connect(args);
  await agent.connect({ ...args, version: '1.21' });
  await agent.connect({ ...args, auth: 'microsoft' });
  assert.equal(stats.joins, 3);
  let release;
  agent.backend.status = () => new Promise((resolve) => { release = resolve; });
  const pending = agent.status();
  await agent.disconnect();
  release({ connected: true, inWorld: true });
  assert.equal((await pending).connected, false);
});

test('cached connection failure cleans up and retries with only the requested ping, preserving loginProbe=false', async (t) => {
  const agent = fixture(t);
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const host = '127.0.0.1', port = server.address().port;
  let connections = 0;
  const version = { name: '1.21.1', protocol: 767 };
  server.on('connection', (socket) => {
    connections++;
    socket.on('error', () => {});
    socket.once('data', () => {
      const body = Buffer.from(JSON.stringify({ version, description: 'Vanilla', players: { online: 0, max: 2 } }));
      socket.end(Buffer.concat([Buffer.from([body.length + 2, 0, body.length]), body]));
    });
  });
  const probe = { host, port, ping: { ok: true, version }, classification: { family: 'vanilla' },
    clientVersion: { version: version.name, supported: true }, loginProbe: { outcome: 'joined' } };
  agent.cache.set(host, port, { probe, decision: { mode: 'mineflayer', backend: 'mineflayer' } });
  const cached = await agent.probe({ host, port, useCache: true });
  assert.equal(cached.decision.fromCache, true);
  assert.equal(cached.decision.probeDigest.protocol, 767);
  let attempts = 0, cleaned = 0;
  agent._makeBackend = () => ({
    name: 'mineflayer', connected: true, inWorld: true, capabilities: () => ({}),
    connect: async () => { if (++attempts === 1) throw new Error('stale'); return {}; },
    state: () => ({ inWorld: true }), disconnect: async () => { cleaned++; },
  });
  const out = await agent.connect({ host, port, loginProbe: false, pingTimeoutMs: 1500 });
  assert.equal(attempts, 2);
  assert.equal(cleaned, 1);
  assert.equal(out.fromCache, false);
  assert.equal(out.mode, 'mineflayer');
  assert.equal(connections, 1);
  assert.equal(agent.cache.list().length, 0);
});

test('HTTP and CLI route targets, negative coordinates, repeatable flags and MCP names consistently', async (t) => {
  const agent = fixture(t);
  const { httpServer } = await runHttpServer({ agent, config: agent.config, logger });
  t.after(() => httpServer.close());
  const port = String(httpServer.address().port);
  const cli = async (...args) => {
    const env = { ...process.env, MC_AGENT_HOST: '127.0.0.1', MC_AGENT_PORT: port, MC_AGENT_RUN_DIR: agent.config.runDir,
      MC_AGENT_SERVERS_FILE: agent.config.serversConfigFile };
    const result = await promisify(execFile)(process.execPath, ['src/legacy/index.js', ...args], { cwd: agent.config.root, env, timeout: 20000 });
    return JSON.parse(result.stdout);
  };
  assert.equal((await (await fetch('http://127.0.0.1:' + port + '/healthz')).json()).ok, true);
  assert.equal((await cli('tool', 'mc_status')).connected, false);
  agent.connect = async (args) => args;
  assert.deepEqual(await cli('connect', '--host', 'example.test', '--port', '25573', '--client-mod', 'a.jar', '--client-mod',
    'b.jar', '--reconnect', '--no-use-cache', '--no-login-probe'), {
    host: 'example.test', port: 25573, clientMods: ['a.jar', 'b.jar'], useCache: false, reconnect: true, loginProbe: false,
  });
  assert.equal((await cli('tool', 'mc_connect', '{"host":"example.test"}')).host, 'example.test');
  agent.backend = { name: 'mineflayer', capabilities: () => ({ goto: true }), goto: (args) => args, disconnect() {} };
  assert.deepEqual(await cli('goto', '-14', '65', '-61', '--wait', '0'), { x: -14, y: 65, z: -61, waitMs: 0 });
});

test('HTTP and CLI reject invalid public arguments before touching the session', async (t) => {
  const agent = fixture(t);
  const calls = [];
  agent.dispatch = (tool, args) => { calls.push(tool); return args; };
  const { httpServer } = await runHttpServer({ agent, config: agent.config, logger });
  t.after(() => httpServer.close());
  const base = 'http://127.0.0.1:' + httpServer.address().port;
  const post = (route, body) => fetch(base + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  for (const [route, body, field] of [
    ['/api/probe', { port: 0 }, 'port'],
    ['/api/connect', { reconnect: 'false' }, 'reconnect'],
    ['/api/disconnect', { keepClient: 1 }, 'keepClient'],
    ['/api/tool', { tool: 'mc_goto', args: { waitMs: -1 } }, 'waitMs'],
  ]) {
    const res = await post(route, body);
    assert.equal(res.status, 400, route);
    const { error } = await res.json();
    assert.equal(error.code, 'INVALID_ARGS');
    assert.deepEqual(error.details.issues[0].path, [field]);
  }
  // No service is reachable here. The CLI must still return the same field error.
  await assert.rejects(promisify(execFile)(process.execPath, [
    'src/legacy/index.js', 'tool', 'mc_goto', '{"waitMs":-1}', '--url', 'http://127.0.0.1:1',
  ], { cwd: agent.config.root, timeout: 20000, env: {
    ...process.env, MC_AGENT_RUN_DIR: agent.config.runDir, MC_AGENT_SERVERS_FILE: agent.config.serversConfigFile,
  } }), (err) => {
    const { error } = JSON.parse(err.stdout);
    assert.equal(error.code, 'INVALID_ARGS');
    assert.deepEqual(error.details.issues[0].path, ['waitMs']);
    return true;
  });
  assert.deepEqual(calls, []);
  const args = { x: -23, z: 1, waitMs: 0, extension: { keep: true } };
  assert.deepEqual(await (await post('/api/tool', { tool: 'goto', args })).json(), { ok: true, result: args });
  assert.deepEqual(calls, ['goto']);
});

test('Mineflayer and real-client controls share native angles, click buttons and durations', async (t) => {
  const { config } = fixture(t);
  const mf = new MineflayerBackend({ config, logger });
  const hmc = new HeadlessMcBackend({ config, logger });
  let click, bridgeClick;
  mf.connected = mf.inWorld = hmc.connected = hmc.inWorld = true;
  mf.bot = {
    entity: { yaw: Math.PI, pitch: 0 },
    look: (yaw, pitch) => Object.assign(mf.bot.entity, { yaw, pitch }),
    waitForTicks: async () => {}, clickWindow: (...values) => { click = values; },
  };
  hmc.instance = '1';
  hmc.bridge = {
    available: true, ensureAvailable: async () => true,
    containerClick: async (args) => { bridgeClick = args; return { container: {} }; },
    state: async () => ({ inWorld: true }),
  };
  const look = await mf.look({ yaw: 0, pitch: 45 });
  assert.equal(mf.bot.entity.yaw, Math.PI);
  assert.equal(mf.bot.entity.pitch, -Math.PI / 4);
  assert.equal(look.state.pitchDeg, 45);
  for (const [mode, button, actual, type] of [['right', 0, 1, 0], ['swap', 6, 6, 2], ['shift', 0, 0, 1]]) {
    await mf.click({ slot: 10, mode, button });
    await hmc.click({ slot: 10, mode, button });
    assert.deepEqual(click, [10, actual, type]);
    assert.equal(bridgeClick.button, actual);
  }
  for (const backend of [mf, hmc]) {
    const result = await backend.wait({ ms: 50, ticks: 8 });
    assert.equal(result.waitedMs, 50);
    assert.equal(result.waitedTicks, 1);
  }
});

test('Mineflayer state clears stale oxygen on land and retains it in water', async (t) => {
  const { config } = fixture(t);
  const mf = new MineflayerBackend({ config, logger });
  mf.connected = mf.inWorld = true;
  mf.bot = {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true, isInWater: false },
    health: 20,
    food: 20,
    oxygenLevel: 0,
    time: { timeOfDay: 1000, age: 1000, day: 0 },
    game: { gameMode: 'survival', dimension: 'overworld' },
    blockAt: (pos) => ({ name: pos.y === 63 ? 'grass_block' : 'air', boundingBox: pos.y === 63 ? 'block' : 'empty' }),
    entities: {},
    players: {},
  };
  assert.equal((await mf.state()).oxygen, null);
  mf.bot.entity.isInWater = true;
  mf.bot.blockAt = () => ({ name: 'water', boundingBox: 'empty' });
  assert.equal((await mf.state()).oxygen, 0);
});

test('Mineflayer movement stops on water contact unless swimming is explicitly allowed', async (t) => {
  const { config } = fixture(t);
  const mf = new MineflayerBackend({ config, logger });
  mf.connected = mf.inWorld = true;
  mf.bot = {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true, isInWater: false },
    health: 20,
    food: 20,
    waitForTicks: async () => {
      mf.bot.entity.isInWater = true;
    },
    setControlState() {},
    blockAt: () => ({ name: 'water', boundingBox: 'empty' }),
    time: { timeOfDay: 1000, age: 1000, day: 0 },
    game: { gameMode: 'survival', dimension: 'overworld' },
    entities: {},
    players: {},
  };
  const stopped = await mf.move({ forward: 1, ticks: 4 });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.reason, 'DANGER_DROWNING');
  assert.equal(stopped.aborted, true);
  const held = {};
  mf.bot.setControlState = (key, value) => { held[key] = value; };
  mf.bot.oxygenLevel = 20;
  mf.bot.waitForTicks = async () => { assert.equal(held.jump, true); };
  const swimming = await mf.move({ forward: 1, jump: true, ticks: 6, allowWater: true });
  assert.equal(swimming.state.inWater, true);
  assert.equal(held.jump, false);
  mf.bot.oxygenLevel = 7;
  mf.bot.waitForTicks = async () => {
    if (!held.forward && held.jump) mf.bot.oxygenLevel = 15;
  };
  const low = await mf.move({ forward: 1, jump: true, ticks: 6, allowWater: true });
  assert.equal(low.reason, 'DANGER_DROWNING');
  assert.equal(mf.bot.oxygenLevel, 15);
  assert.equal(held.jump, false);
  assert.equal(held.forward, false);
  let turned = false;
  mf.bot.oxygenLevel = 20;
  mf.bot.entity.position = new Vec3(0.5, 62, 0.5);
  mf.bot.blockAt = p => ({ name: p.x === 0 && p.y >= 63 ? 'air' : p.y >= 64 ? 'ice' : 'water',
    boundingBox: p.y >= 64 && p.x !== 0 ? 'block' : 'empty' });
  mf.look = async ({ yaw }) => { assert.equal(yaw, 90); turned = true; };
  mf.bot.waitForTicks = async () => { mf.bot.entity.position.x = turned ? 0.5 : 1.5; };
  const escape = await mf.move({ forward: 1, jump: true, ticks: 10, allowWater: true });
  assert.equal(escape.reason, 'DANGER_DROWNING');
  assert.equal(turned, true);
  assert.equal(held.forward, false);
  assert.equal(held.jump, false);

  // Even without a prior lastBreath, a swimmer trapped under ice steers toward nearby open water
  let openYaw = null;
  mf._swimSurface = null;
  mf.bot.oxygenLevel = 4;
  mf.bot.entity.position = new Vec3(0.5, 62, 0.5);
  mf.bot.blockAt = p => {
    const openCol = p.x === 2 && p.z === 0;
    if (openCol && p.y >= 63) return { name: 'air', boundingBox: 'empty' };
    if (p.y >= 64) return { name: 'ice', boundingBox: 'block' };
    return { name: 'water', boundingBox: 'empty' };
  };
  mf.look = async ({ yaw }) => { openYaw = yaw; };
  mf.bot.waitForTicks = async () => {
    if (openYaw !== null) {
      mf.bot.entity.position.x = 2.5;
      mf.bot.oxygenLevel = 20;
    }
  };
  const coldEscape = await mf.move({ forward: 0, jump: true, ticks: 10, allowWater: true });
  assert.equal(coldEscape.reason, 'DANGER_DROWNING');
  assert.equal(openYaw, -90);
});

test('Mineflayer movement allows emergency escape at low health while preserving other safety aborts', async (t) => {
  const { config } = fixture(t);
  const mf = new MineflayerBackend({ config, logger });
  mf.connected = mf.inWorld = true;
  const held = {};
  mf.bot = {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true, isInWater: false, isInLava: false },
    health: 6,
    food: 20,
    waitForTicks: async () => {},
    setControlState: (key, value) => { held[key] = value; },
    blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
    time: { timeOfDay: 1000, age: 1000, day: 0 },
    game: { gameMode: 'survival', dimension: 'overworld' },
    entities: {},
    players: {},
  };
  const blocked = await mf.move({ forward: 1, ticks: 2 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'DANGER_LOW_HEALTH');
  const escaped = await mf.move({ forward: 1, ticks: 2, emergencyEscape: true });
  assert.equal(escaped.ok, true);
  assert.equal(escaped.aborted, undefined);
  assert.equal(held.forward, false, 'controls are released after the emergency step');

  mf.bot.blockAt = () => ({ name: 'lava', boundingBox: 'empty' });
  const lava = await mf.move({ forward: 1, ticks: 2, emergencyEscape: true });
  assert.equal(lava.ok, false);
  assert.equal(lava.reason, 'DANGER_LAVA');

  mf.bot.blockAt = () => ({ name: 'water', boundingBox: 'empty' });
  const water = await mf.move({ forward: 1, ticks: 2, emergencyEscape: true });
  assert.equal(water.ok, false);
  assert.equal(water.reason, 'DANGER_DROWNING');

  mf.bot.blockAt = () => ({ name: 'air', boundingBox: 'empty' });
  mf.bot.health = 0;
  const dead = await mf.move({ forward: 1, ticks: 2, emergencyEscape: true });
  assert.equal(dead.ok, false);
  assert.equal(dead.reason, 'DEATH');
});

test('a stale bridge descriptor cannot route actions to another game process', async (t) => {
  const { config } = fixture(t);
  const client = new ClientBridgeClient({ profileDir: config.runDir, expectedPid: 12345 });
  writeFileSync(client.descriptorPath(), JSON.stringify({ pid: 98765, port: 12345, token: 'test' }));
  client.request = async () => { throw new Error('unexpected request'); };
  assert.equal(await client.ensureAvailable(), false);
  assert.equal(client.port, null);
  assert.match(client.lastError, /process/);
});

test('HTTP preserves failed tool details and accepts both Lua spellings', async t => {
  const agent = fixture(t);
  const { httpServer } = await runHttpServer({ agent, config: agent.config, logger });
  t.after(() => httpServer.close());
  const url = 'http://127.0.0.1:' + httpServer.address().port + '/api/tool';
  const post = async (tool, args) => (await fetch(url, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tool, args }) })).json();
  const schema = await (await fetch(url + 's/mc_lua')).json();
  assert.ok(schema.result.inputSchema.properties.action.enum.includes('discover'));
  const compact = await (await fetch(url + 's?name=lua&compact=1')).json();
  assert.equal(compact.result.tool, 'mc_lua');
  assert.deepEqual(compact.result.required, ['action']);
  assert.ok(compact.result.fields.action.includes('run'));
  assert.equal((await fetch(url + 's/nonexistent')).status, 404);
  for (const tool of ['lua', 'mc_lua']) {
    const res = await post(tool, { action: 'discover' });
    assert.equal(res.error.code, 'NOT_CONNECTED');
  }
  agent.dispatch = () => ({ ok: false, state: 'failed', blocker: 'missing materials', trace: ['craft'] });
  const failure = await post('state', {});
  assert.equal(failure.ok, false);
  assert.equal(failure.error.message, 'missing materials');
  assert.deepEqual(failure.result.trace, ['craft']);
});
