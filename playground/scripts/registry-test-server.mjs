#!/usr/bin/env node
/**
 * Lifecycle helper for the isolated playground REGISTRY TEST copy.
 *
 *   node playground/scripts/registry-test-server.mjs start
 *   node playground/scripts/registry-test-server.mjs stop
 *   node playground/scripts/registry-test-server.mjs status
 *   node playground/scripts/registry-test-server.mjs rcon <command...>
 *
 * Target: playground/server-registry-test (copy of playground/server, NEVER the live
 * 25565 server), 127.0.0.1:25575, RCON 25595. Logs go to evidence/logs/.
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PLAY = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const ROOT = path.resolve(PLAY, '..');
const SERVER = path.join(PLAY, 'server-registry-test');
const EVIDENCE_LOGS = path.join(ROOT, 'evidence', 'logs');
const RUN_PIDS = path.join(ROOT, 'run', 'pids');
const LOG = path.join(EVIDENCE_LOGS, 'playground-registry-test-server.log');
const PID_FILE = path.join(RUN_PIDS, 'playground-registry-test.json');
const PORT = 25575;
const RCON_PORT = 25595;
const NEOFORGE_VERSION = '21.1.268';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resolveJava() {
  const candidates = [];
  if (process.env.JAVA_HOME) candidates.push(path.join(process.env.JAVA_HOME, 'bin', 'java.exe'));
  candidates.push('C:/Program Files/Eclipse Adoptium/jdk-21.0.12.8-hotspot/bin/java.exe');
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return 'java';
}

function tcpOpen(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host, port });
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeoutMs, () => finish(false));
    s.on('connect', () => finish(true));
    s.on('error', () => finish(false));
  });
}

function readPid() {
  try {
    return JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function tail(file, n = 40) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-n).join('\n');
  } catch {
    return '(no log yet)';
  }
}

function readServerProperties() {
  const out = {};
  try {
    for (const line of fs.readFileSync(path.join(SERVER, 'server.properties'), 'utf8').split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf('=');
      if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
    }
  } catch {
    /* ignore */
  }
  return out;
}

async function rconExec(command, opts = {}) {
  const props = readServerProperties();
  const host = '127.0.0.1';
  const port = Number(opts.port || props['rcon.port'] || RCON_PORT);
  const password = opts.password || props['rcon.password'] || '';
  const timeoutMs = opts.timeoutMs || 6000;
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let buf = Buffer.alloc(0);
    let state = 'auth';
    const responses = [];
    let timer = null;
    const finish = (err) => {
      if (timer) clearTimeout(timer);
      socket.destroy();
      err ? reject(err) : resolve(responses.join('\n'));
    };
    const armTimer = (ms) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => finish(state === 'authed' ? null : new Error(`RCON timeout (${ms}ms) on ${host}:${port}`)), ms);
    };
    armTimer(timeoutMs);
    const send = (id, type, body) => {
      const payload = Buffer.from(body, 'utf8');
      const len = 4 + 4 + payload.length + 2;
      const pkt = Buffer.alloc(4 + len);
      pkt.writeInt32LE(len, 0);
      pkt.writeInt32LE(id, 4);
      pkt.writeInt32LE(type, 8);
      payload.copy(pkt, 12);
      pkt[12 + payload.length] = 0;
      pkt[13 + payload.length] = 0;
      socket.write(pkt);
    };
    socket.on('connect', () => send(1, 3, password));
    socket.on('error', (e) => finish(new Error(`RCON error: ${e.message}`)));
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readInt32LE(0);
        if (buf.length < 4 + len) break;
        const pkt = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);
        if (pkt.length < 10) continue;
        const id = pkt.readInt32LE(0);
        const type = pkt.readInt32LE(4);
        let end = 8;
        while (end < pkt.length && pkt[end] !== 0) end++;
        const body = pkt.subarray(8, end).toString('utf8');
        if (state === 'auth') {
          if (type === 2 && id === -1) return finish(new Error('RCON authentication failed (wrong password)'));
          if (type === 2) {
            state = 'authed';
            send(2, 2, command);
            armTimer(Math.min(700, timeoutMs));
          }
        } else if (type === 0 && id === 2) {
          responses.push(body);
          armTimer(Math.min(400, timeoutMs));
        }
      }
    });
  });
}

async function waitReady({ timeoutMs = 240000 } = {}) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  while (Date.now() < deadline) {
    const info = readPid();
    if (info && !isAlive(info.pid)) return { ok: false, reason: 'process-exited', tail: tail(LOG, 50) };
    const text = tail(LOG, 600);
    const doneLine = text.split('\n').find((l) => /Done \(\d/.test(l));
    const portOpen = await tcpOpen('127.0.0.1', PORT);
    if (doneLine && portOpen) return { ok: true, elapsedMs: Date.now() - started, doneLine };
    await sleep(700);
  }
  return { ok: false, reason: 'timeout', tail: tail(LOG, 60) };
}

async function start({ timeoutMs = 240000 } = {}) {
  if (!fs.existsSync(SERVER)) {
    console.error(`[registry-test-server] missing ${SERVER}`);
    return 1;
  }
  fs.mkdirSync(EVIDENCE_LOGS, { recursive: true });
  fs.mkdirSync(RUN_PIDS, { recursive: true });
  const existing = readPid();
  if (existing && isAlive(existing.pid)) {
    console.log(`[registry-test-server] already running pid ${existing.pid} port ${PORT}`);
    return 0;
  }
  if (await tcpOpen('127.0.0.1', PORT)) {
    console.error(`[registry-test-server] port ${PORT} is already in use; refusing to start`);
    return 1;
  }
  if (!fs.existsSync(path.join(SERVER, 'mods', 'minecraftagentmux-compat-0.2.1.jar'))) {
    console.error('[registry-test-server] copy mods/ does not contain minecraftagentmux-compat-0.2.1.jar');
    return 1;
  }
  const java = resolveJava();
  const winArgs = path.join(SERVER, 'libraries', 'net', 'neoforged', 'neoforge', NEOFORGE_VERSION, 'win_args.txt');
  if (!fs.existsSync(winArgs)) {
    console.error(`[registry-test-server] missing ${winArgs}`);
    return 1;
  }
  const logFd = fs.openSync(LOG, 'w');
  const args = ['-Dfile.encoding=UTF-8', '@user_jvm_args.txt', `@libraries/net/neoforged/neoforge/${NEOFORGE_VERSION}/win_args.txt`, 'nogui'];
  const child = spawn(java, args, { cwd: SERVER, detached: true, windowsHide: true, stdio: ['ignore', logFd, logFd] });
  child.unref();
  fs.closeSync(logFd);
  const info = { pid: child.pid, port: PORT, rconPort: RCON_PORT, startedAt: new Date().toISOString(), log: LOG, dir: SERVER, neoForge: NEOFORGE_VERSION };
  fs.writeFileSync(PID_FILE, JSON.stringify(info, null, 2));
  console.log(`[registry-test-server] starting pid ${child.pid} port ${PORT} (log ${LOG})...`);
  const ready = await waitReady({ timeoutMs });
  if (!ready.ok) {
    console.error(`[registry-test-server] failed to become ready (${ready.reason})`);
    console.error(ready.tail);
    return 1;
  }
  info.readyAt = new Date().toISOString();
  info.startupMs = ready.elapsedMs;
  info.doneLine = ready.doneLine;
  fs.writeFileSync(PID_FILE, JSON.stringify(info, null, 2));
  console.log(`[registry-test-server] READY in ${(ready.elapsedMs / 1000).toFixed(1)}s: ${ready.doneLine}`);
  return 0;
}

async function stop() {
  const info = readPid();
  if (!info || !isAlive(info.pid)) {
    fs.rmSync(PID_FILE, { force: true });
    console.log('[registry-test-server] not running');
    return 0;
  }
  const pid = info.pid;
  console.log(`[registry-test-server] stopping pid ${pid} via RCON stop...`);
  try {
    await rconExec('stop', { timeoutMs: 4000 });
  } catch (e) {
    console.log(`[registry-test-server] RCON stop failed (${e.message}); will terminate process`);
  }
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline && isAlive(pid)) await sleep(500);
  if (isAlive(pid)) {
    console.log('[registry-test-server] graceful stop timed out; terminating process');
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    await sleep(1500);
  }
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
    await sleep(1000);
  }
  for (let i = 0; i < 20 && (await tcpOpen('127.0.0.1', PORT, 300)); i++) await sleep(300);
  const portStill = await tcpOpen('127.0.0.1', PORT, 300);
  if (!isAlive(pid)) fs.rmSync(PID_FILE, { force: true });
  console.log(`[registry-test-server] stopped (pid ${pid} alive=${isAlive(pid)}, port ${PORT} open=${portStill})`);
  return portStill || isAlive(pid) ? 1 : 0;
}

const [cmd = 'status', ...rest] = process.argv.slice(2);
let code = 0;
if (cmd === 'start') {
  const ti = rest.indexOf('--timeout');
  code = await start({ timeoutMs: ti >= 0 ? Number(rest[ti + 1]) * 1000 : 240000 });
} else if (cmd === 'stop') {
  code = await stop();
} else if (cmd === 'status') {
  const info = readPid();
  const alive = info ? isAlive(info.pid) : false;
  const portOpen = await tcpOpen('127.0.0.1', PORT);
  console.log(`STATUS: ${alive && portOpen ? 'running' : alive ? 'starting' : 'stopped'} (pid ${info?.pid ?? '-'}, port ${PORT} open=${portOpen})`);
  try {
    const list = await rconExec('list', { timeoutMs: 4000 });
    console.log(`RCON: ${list.trim()}`);
  } catch (e) {
    console.log(`RCON: unreachable (${e.message})`);
  }
  code = alive ? 0 : 1;
} else if (cmd === 'rcon') {
  try {
    const out = await rconExec(rest.join(' '));
    process.stdout.write(out.endsWith('\n') ? out : out + '\n');
  } catch (e) {
    console.error(`[registry-test-server] rcon failed: ${e.message}`);
    code = 1;
  }
} else {
  console.error('usage: node playground/scripts/registry-test-server.mjs <start|stop|status|rcon ...>');
  code = 2;
}
process.exit(code);
