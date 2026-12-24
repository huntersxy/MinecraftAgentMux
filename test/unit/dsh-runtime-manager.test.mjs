import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import {
  extractTarGz,
  normalizeRuntimeSettings,
  resolveSourceUrl,
  RuntimeManager,
} from '../../integrations/dsh-companion-plugin/lib/runtime-manager.js';

function tarHeader(name, size, type = '0', mode = 0o644) {
  const header = Buffer.alloc(512, 0);
  Buffer.from(name, 'utf8').copy(header, 0, 0, Math.min(100, Buffer.byteLength(name)));
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(type, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function makeTarGz(entries) {
  const chunks = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content || '', 'utf8');
    chunks.push(tarHeader(entry.name, entry.type === '5' ? 0 : content.length, entry.type || '0', entry.mode));
    if (entry.type !== '5') {
      chunks.push(content);
      const pad = (512 - (content.length % 512)) % 512;
      if (pad) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

test('extractTarGz strips the archive root and rejects traversal entries', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'mc-tar-test-'));
  try {
    const dest = path.join(temp, 'out');
    const archive = makeTarGz([
      { name: 'MinecraftAgentMux-master/', type: '5' },
      { name: 'MinecraftAgentMux-master/package.json', content: '{"name":"minecraft-agent-mux","version":"1.2.3"}' },
      { name: 'MinecraftAgentMux-master/src/legacy/index.js', content: 'console.log("ok")' },
      { name: 'MinecraftAgentMux-master/src/nested/data.txt', content: 'nested' },
    ]);
    const result = extractTarGz(archive, dest);
    assert.equal(result.fileCount, 3);
    assert.equal(JSON.parse(readFileSync(path.join(dest, 'package.json'), 'utf8')).version, '1.2.3');
    assert.equal(readFileSync(path.join(dest, 'src', 'nested', 'data.txt'), 'utf8'), 'nested');

    const bad = makeTarGz([
      { name: 'root/', type: '5' },
      { name: 'root/../../outside.txt', content: 'nope' },
    ]);
    assert.throws(() => extractTarGz(bad, path.join(temp, 'bad')), /路径不安全/);
    assert.equal(existsSync(path.join(temp, 'outside.txt')), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('normalizeRuntimeSettings derives defaults and validates bounds', () => {
  const settings = normalizeRuntimeSettings({ autoStart: false, updateIntervalHours: 99999 }, { baseUrl: 'http://127.0.0.1:9999/' });
  assert.equal(settings.autoStart, false);
  assert.equal(settings.autoInstall, true);
  assert.equal(settings.useLocalCheckout, true);
  assert.equal(settings.baseUrl, 'http://127.0.0.1:9999');
  assert.equal(settings.updateIntervalHours, 24 * 30);
  assert.equal(settings.sourceUrl, null);
  assert.match(resolveSourceUrl(settings), /MinecraftAgentMux\/tar\.gz\/refs\/heads\/master$/);
  assert.match(resolveSourceUrl({ branch: 'release/v1', sourceUrl: null }), /heads\/release\/v1$/);
  assert.equal(settings.installDir, path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'mc-companion', 'runtime'));
  assert.throws(() => normalizeRuntimeSettings({ installDir: path.join(os.tmpdir(), 'not-managed') }), /必须位于/);
  assert.throws(() => normalizeRuntimeSettings({ sourceSha256: 'abc' }), /64 位十六进制/);
});

test('RuntimeManager starts and stops a managed MinecraftAgentMux process', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'mc-runtime-test-'));
  const home = path.join(temp, 'dsh-home');
  mkdirSync(home, { recursive: true });
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const project = path.join(home, 'mc-companion', 'runtime');
  mkdirSync(path.join(project, 'src', 'legacy'), { recursive: true });
  for (const dep of ['mineflayer', path.join('@modelcontextprotocol', 'sdk'), 'minecraft-data']) {
    mkdirSync(path.join(project, 'node_modules', dep), { recursive: true });
    writeFileSync(path.join(project, 'node_modules', dep, 'package.json'), '{"name":"stub"}');
  }
  writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'minecraft-agent-mux', version: '0.0.1-test' }));
  writeFileSync(path.join(project, 'src', 'legacy', 'index.js'), [
    "import http from 'node:http';",
    "const portArg = process.argv.indexOf('--port');",
    "const port = Number(portArg >= 0 ? process.argv[portArg + 1] : process.env.MC_AGENT_PORT);",
    "const server = http.createServer((req, res) => {",
    "  if (req.url === '/healthz') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, name: 'minecraft-agent-mux', version: '0.0.1-test', pid: process.pid })); return; }",
    "  if (req.url === '/api/shutdown' && req.method === 'POST') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true })); setTimeout(() => process.exit(0), 10); return; }",
    "  res.writeHead(404); res.end('{}');",
    "});",
    "server.listen(port, '127.0.0.1');",
  ].join('\n'));

  const port = await freePort();
  const ctx = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    get() { return undefined; },
  };
  const manager = new RuntimeManager(ctx, {
    baseUrl: `http://127.0.0.1:${port}`,
    runtime: {
      autoStart: false,
      autoInstall: false,
      useLocalCheckout: false,
      installDir: project,
      startTimeoutMs: 15000,
    },
  });
  try {
    const status = await manager.start();
    assert.equal(status.phase, 'running');
    assert.equal(status.mode, 'managed');
    assert.equal(status.healthy, true);
    assert.equal(status.version, '0.0.1-test');
    assert.ok(status.managedPid > 0);
    assert.match(status.logs.join('\n'), /MinecraftAgentMux 已就绪/);
    const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json());
    assert.equal(health.pid, status.managedPid);

    const stopped = await manager.stop();
    assert.equal(stopped.phase, 'idle');
    assert.equal(stopped.healthy, false);
    assert.equal(stopped.managedPid, null);
  } finally {
    await manager.dispose();
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    rmSync(temp, { recursive: true, force: true });
  }
});

test('RuntimeManager owner API serves status and proxies requests with owner auth', async () => {
  const targetPort = await freePort();
  const target = http.createServer((req, res) => {
    if (req.url === '/ui/voxel-viewer.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('export class VoxelViewer {}\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: { path: req.url, method: req.method } }));
  });
  await new Promise((resolve) => target.listen(targetPort, '127.0.0.1', resolve));
  const apiPort = await freePort();
  let route = null;
  const ctx = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    get() { return undefined; },
    inject(deps, callback) {
      assert.deepEqual(deps, ['webServer']);
      callback({
        effect(fn) { fn(); },
        webServer: {
          register(registered) {
            route = registered;
            return () => {};
          },
        },
      });
    },
  };
  const manager = new RuntimeManager(ctx, {
    baseUrl: `http://127.0.0.1:${targetPort}`,
    runtime: {
      autoStart: false,
      autoInstall: false,
      useLocalCheckout: false,
      installDir: path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'mc-companion', 'never-used-runtime'),
    },
  });
  manager.installApi();
  assert.equal(route.kind, 'prefix');
  assert.equal(route.path, '/api/mc-companion');
  assert.equal(route.auth, 'required');
  const apiServer = http.createServer((req, res) => {
    const peer = req.headers['x-test-owner'] === '0' ? { principal: { kind: 'guest' } } : { principal: { kind: 'owner' } };
    void route.handler(req, res, peer);
  });
  await new Promise((resolve) => apiServer.listen(apiPort, '127.0.0.1', resolve));
  try {
    const statusRes = await fetch(`http://127.0.0.1:${apiPort}/api/mc-companion/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.result.baseUrl, `http://127.0.0.1:${targetPort}`);
    assert.equal(statusJson.result.mode, 'external');
    assert.equal(statusJson.result.healthy, true);

    const proxyRes = await fetch(`http://127.0.0.1:${apiPort}/api/mc-companion/proxy/api/dashboard?x=1`);
    assert.equal(proxyRes.status, 200);
    const proxyJson = await proxyRes.json();
    assert.equal(proxyJson.result.path, '/api/dashboard?x=1');
    assert.equal(proxyJson.result.method, 'GET');

    const viewerRes = await fetch(`http://127.0.0.1:${apiPort}/api/mc-companion/proxy/ui/voxel-viewer.js`);
    assert.equal(viewerRes.status, 200);
    assert.match(viewerRes.headers.get('content-type') || '', /javascript/);
    assert.match(await viewerRes.text(), /export class VoxelViewer/);
    const viewerPost = await fetch(`http://127.0.0.1:${apiPort}/api/mc-companion/proxy/ui/voxel-viewer.js`, { method: 'POST', body: '{}' });
    assert.equal(viewerPost.status, 400);

    // The embedded map page and its static assets are proxied read-only.
    const mapPage = await fetch(`http://127.0.0.1:${apiPort}/api/mc-companion/proxy/ui/index.html?embed=1`);
    assert.equal(mapPage.status, 200);
    assert.equal((await mapPage.json()).result.path, '/ui/index.html?embed=1');
    const mapAsset = await fetch(`http://127.0.0.1:${apiPort}/api/mc-companion/proxy/ui/map-viewer.js`);
    assert.equal(mapAsset.status, 200);
    const mapPost = await fetch(`http://127.0.0.1:${apiPort}/api/mc-companion/proxy/ui/index.html`, { method: 'POST', body: '{}' });
    assert.equal(mapPost.status, 400);
    const nonUiAsset = await fetch(`http://127.0.0.1:${apiPort}/api/mc-companion/proxy/secret.txt`);
    assert.equal(nonUiAsset.status, 400);

    const forbiddenRes = await fetch(`http://127.0.0.1:${apiPort}/api/mc-companion/status`, { headers: { 'x-test-owner': '0' } });
    assert.equal(forbiddenRes.status, 403);
    const blockedProxy = await fetch(`http://127.0.0.1:${apiPort}/api/mc-companion/proxy/api/shutdown`, { method: 'POST', body: '{}' });
    assert.equal(blockedProxy.status, 403);
  } finally {
    await new Promise((resolve) => apiServer.close(resolve));
    await new Promise((resolve) => target.close(resolve));
  }
});

test('RuntimeManager reconciles a reachable service after child exit (code 0) and refreshes stale errors', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'mc-runtime-reconcile-'));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = temp;
  const port = await freePort();
  let up = true;
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/healthz' && up) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name: 'minecraft-agent-mux', version: '0.1.0-external', pid: process.pid }));
      return;
    }
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((resolve) => healthServer.listen(port, '127.0.0.1', resolve));
  const ctx = { logger: { info() {}, warn() {}, debug() {}, error() {} }, get() { return undefined; } };
  const manager = new RuntimeManager(ctx, {
    baseUrl: `http://127.0.0.1:${port}`,
    runtime: { autoStart: false, useLocalCheckout: false },
  });
  try {
    manager.phase = 'error';
    manager.mode = 'local-checkout';
    manager.lastError = 'MinecraftAgentMux exited (code 0)';
    manager.health = null;
    manager._childEpoch = 7;

    await manager._settleChildExit(7, 0, null);
    const adopted = manager.getStatus();
    assert.equal(adopted.phase, 'running');
    assert.equal(adopted.healthy, true);
    assert.equal(adopted.mode, 'external');
    assert.equal(adopted.lastError, null);
    assert.equal(adopted.version, '0.1.0-external');
    assert.equal(adopted.health.pid, process.pid);

    await assert.rejects(() => manager.stop(), /不会停止/);
    assert.equal(manager.getStatus().phase, 'running', 'refusing to stop an external instance must keep it healthy');

    up = false;
    const down = await manager.refreshStatus({ timeoutMs: 500 });
    assert.equal(down.phase, 'error');
    assert.equal(down.healthy, false);
    assert.match(down.lastError, /不可达/);

    up = true;
    const recovered = await manager.refreshStatus();
    assert.equal(recovered.phase, 'running');
    assert.equal(recovered.healthy, true);
    assert.equal(recovered.lastError, null);
  } finally {
    await manager.dispose();
    await new Promise((resolve) => healthServer.close(resolve));
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    rmSync(temp, { recursive: true, force: true });
  }
});

test('RuntimeManager saves runtime settings through configEditor without touching other fields', async () => {
  let nextConfig = null;
  let editedEntry = null;
  const ctx = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    fiber: { entry: { id: 'mc-agent-companion' } },
    get(name) {
      if (name !== 'configEditor') return undefined;
      return {
        async edit(entry, change) {
          editedEntry = entry;
          nextConfig = change({
            baseUrl: 'http://127.0.0.1:8767',
            mcpServerName: 'minecraft-agent-mux',
            runtime: { autoStart: true, autoInstall: true, installDir: '/old' },
          }, {});
        },
      };
    },
  };
  const manager = new RuntimeManager(ctx, { baseUrl: 'http://127.0.0.1:8767', runtime: { autoStart: false } });
  const result = await manager.saveSettings({
    autoStart: false,
    autoUpdate: true,
    updateIntervalHours: 12,
    installDir: '',
    branch: 'release',
    sourceUrl: '',
  });
  assert.equal(result.saved, true);
  assert.equal(editedEntry.id, 'mc-agent-companion');
  assert.equal(nextConfig.baseUrl, 'http://127.0.0.1:8767');
  assert.equal(nextConfig.mcpServerName, 'minecraft-agent-mux');
  assert.equal(nextConfig.runtime.autoStart, false);
  assert.equal(nextConfig.runtime.autoUpdate, true);
  assert.equal(nextConfig.runtime.updateIntervalHours, 12);
  assert.equal(nextConfig.runtime.branch, 'release');
  assert.equal('installDir' in nextConfig.runtime, false);
  assert.equal('sourceUrl' in nextConfig.runtime, false);
});
