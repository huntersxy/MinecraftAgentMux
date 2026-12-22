#!/usr/bin/env node
/**
 * Playground NeoForge 1.21.1 server lifecycle helper.
 *
 *   node playground/scripts/server.mjs start [--timeout 420]
 *   node playground/scripts/server.mjs stop
 *   node playground/scripts/server.mjs update-compat
 *   node playground/scripts/server.mjs status
 *   node playground/scripts/server.mjs logs [lines]
 *   node playground/scripts/server.mjs rcon <command...>
 *   node playground/scripts/server.mjs wait-ready [--timeout 420]
 *
 * Dedicated offline server: playground/server, 127.0.0.1:25565, RCON 25585.
 * State (PIDs, console logs) stays under playground/run/.
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rconExec } from './rcon.mjs';

const PLAY = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SERVER = path.join(PLAY, 'server');
const RUN = path.join(PLAY, 'run');
const LOGS = path.join(RUN, 'logs');
const PIDS = path.join(RUN, 'pids');
const CONSOLE_LOG = path.join(LOGS, 'server-console.log');
const PID_FILE = path.join(PIDS, 'server.json');
const SERVER_PORT = 25565;
const RCON_PORT = 25585;
const NEOFORGE_VERSION = '21.1.268';

function ensureDirs() {
  for (const d of [RUN, LOGS, PIDS]) fs.mkdirSync(d, { recursive: true });
}

function resolveJava() {
  const candidates = [];
  if (process.env.JAVA_HOME) candidates.push(path.join(process.env.JAVA_HOME, 'bin', 'java.exe'));
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return 'java';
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

function tail(file, n = 30) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-n).join('\n');
  } catch {
    return '(no log yet)';
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function captureCommand(cmd, args, timeoutMs = 8000) {
  ensureDirs();
  const tmp = path.join(RUN, 'tmp', `capture-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  const fd = fs.openSync(tmp, 'w');
  let r;
  try {
    r = spawnSync(cmd, args, { stdio: ['ignore', fd, fd], timeout: timeoutMs, windowsHide: true });
  } finally {
    fs.closeSync(fd);
  }
  let out = '';
  try {
    out = fs.readFileSync(tmp, 'utf8');
    fs.rmSync(tmp, { force: true });
  } catch {
    /* ignore */
  }
  return { status: r.status, output: out };
}

async function waitReady({ timeoutMs = 420000 } = {}) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  while (Date.now() < deadline) {
    const pidInfo = readPid();
    if (pidInfo && !isAlive(pidInfo.pid)) {
      return { ok: false, reason: 'process-exited', tail: tail(CONSOLE_LOG, 40) };
    }
    const log = tail(CONSOLE_LOG, 400);
    const doneLine = log.split('\n').find((l) => /Done \(\d/.test(l));
    const portOpen = await tcpOpen('127.0.0.1', SERVER_PORT);
    if (doneLine && portOpen) {
      let rconOk = false;
      let list = '';
      try {
        list = await rconExec('list', { timeoutMs: 4000 });
        rconOk = true;
      } catch {
        /* rcon may still be starting */
      }
      return { ok: true, elapsedMs: Date.now() - started, doneLine, rconOk, list };
    }
    await sleep(700);
  }
  return { ok: false, reason: 'timeout', tail: tail(CONSOLE_LOG, 40) };
}

// Unlike prepare.mjs, never sync the mods directory or rewrite an existing world configuration.
async function updateCompat() {
  const info = readPid();
  if ((info && isAlive(info.pid)) || await tcpOpen('127.0.0.1', SERVER_PORT)) {
    throw new Error('Stop the playground server before updating Compat');
  }
  const name = 'minecraftagentmux-compat-0.3.0.jar';
  const source = path.resolve(PLAY, '../compat-mod/build/libs', name);
  const targets = [name, 'minecraftagentmux-compat-0.2.1.jar'].map(file => path.join(SERVER, 'mods', file)).filter(file => fs.existsSync(file));
  if (targets.length !== 1) throw new Error('Expected one existing Compat jar. Refusing to install a duplicate.');
  const [target] = targets;
  if (!fs.lstatSync(target).isFile()) throw new Error('Expected a regular Compat jar');
  const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const expected = hash(source);
  const previous = hash(target);
  if (previous !== expected) {
    ensureDirs();
    const backup = path.join(RUN, 'compat-' + previous + '.bak');
    if (!fs.existsSync(backup)) fs.copyFileSync(target, backup, fs.constants.COPYFILE_EXCL);
    if (hash(backup) !== previous) throw new Error('Cannot verify previous Compat backup');
    const staged = target + '.new';
    fs.copyFileSync(source, staged, fs.constants.COPYFILE_EXCL);
    if (hash(staged) !== expected) throw new Error('Incomplete Compat staging copy');
    fs.renameSync(staged, target);
  }
  if (hash(target) !== expected) throw new Error('Installed Compat failed verification');
  console.log('[server] verified ' + path.basename(target) + ' sha256=' + expected);
}

async function start({ timeoutMs = 420000 } = {}) {
  ensureDirs();
  const existing = readPid();
  if (existing && isAlive(existing.pid)) {
    const ready = await waitReady({ timeoutMs: 15000 });
    console.log(`[server] already running: pid ${existing.pid}, port ${SERVER_PORT}, ready=${ready.ok}`);
    return 0;
  }
  if (await tcpOpen('127.0.0.1', SERVER_PORT)) {
    console.error(`[server] port ${SERVER_PORT} is already in use by another process; refusing to start`);
    return 1;
  }
  const java = resolveJava();
  const winArgs = path.join(SERVER, 'libraries', 'net', 'neoforged', 'neoforge', NEOFORGE_VERSION, 'win_args.txt');
  if (!fs.existsSync(winArgs)) {
    console.error(`[server] missing ${winArgs}; run the NeoForge ${NEOFORGE_VERSION} installer first`);
    return 1;
  }
  const logFd = fs.openSync(CONSOLE_LOG, 'w');
  const args = ['-Dfile.encoding=UTF-8', '@user_jvm_args.txt', `@libraries/net/neoforged/neoforge/${NEOFORGE_VERSION}/win_args.txt`, 'nogui'];
  const t0 = Date.now();
  const child = spawn(java, args, { cwd: SERVER, detached: true, windowsHide: true, stdio: ['ignore', logFd, logFd] });
  child.unref();
  fs.closeSync(logFd);
  const info = {
    pid: child.pid,
    port: SERVER_PORT,
    rconPort: RCON_PORT,
    startedAt: new Date().toISOString(),
    consoleLog: CONSOLE_LOG,
    java,
    neoForge: NEOFORGE_VERSION,
  };
  fs.writeFileSync(PID_FILE, JSON.stringify(info, null, 2));
  console.log(`[server] starting NeoForge ${NEOFORGE_VERSION} server (pid ${child.pid}, port ${SERVER_PORT})...`);
  const ready = await waitReady({ timeoutMs });
  if (!ready.ok) {
    console.error(`[server] failed to become ready (${ready.reason})`);
    console.error(ready.tail);
    return 1;
  }
  info.readyAt = new Date().toISOString();
  info.startupMs = ready.elapsedMs;
  info.doneLine = ready.doneLine;
  fs.writeFileSync(PID_FILE, JSON.stringify(info, null, 2));
  console.log(`[server] READY in ${(ready.elapsedMs / 1000).toFixed(1)}s: ${ready.doneLine}`);
  console.log(`[server] RCON ${ready.rconOk ? 'ok' : 'unreachable'}: ${ready.list.trim()}`);
  console.log(`[server] console log: ${CONSOLE_LOG}`);
  return 0;
}

async function stop() {
  ensureDirs();
  const info = readPid();
  if (!info || !isAlive(info.pid)) {
    fs.rmSync(PID_FILE, { force: true });
    console.log('[server] not running');
    return 0;
  }
  const pid = info.pid;
  console.log(`[server] stopping pid ${pid} via RCON stop...`);
  try {
    await rconExec('stop', { timeoutMs: 4000 });
  } catch (e) {
    console.log(`[server] RCON stop failed (${e.message}); falling back to process termination`);
  }
  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) break;
    await sleep(500);
  }
  if (isAlive(pid)) {
    console.log('[server] graceful stop timed out; force killing process');
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    await sleep(1500);
  }
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
    await sleep(1500);
  }
  for (let i = 0; i < 20; i++) {
    if (!(await tcpOpen('127.0.0.1', SERVER_PORT, 300))) break;
    await sleep(300);
  }
  if (!isAlive(pid)) fs.rmSync(PID_FILE, { force: true });
  const portStill = await tcpOpen('127.0.0.1', SERVER_PORT, 300);
  console.log(`[server] stopped (pid ${pid} alive=${isAlive(pid)}, port ${SERVER_PORT} open=${portStill})`);
  return portStill || isAlive(pid) ? 1 : 0;
}

async function status() {
  ensureDirs();
  const info = readPid();
  const alive = info ? isAlive(info.pid) : false;
  const portOpen = await tcpOpen('127.0.0.1', SERVER_PORT);
  let rconOk = false;
  let players = '';
  let rconError = '';
  if (portOpen) {
    try {
      players = (await rconExec('list', { timeoutMs: 4000 })).trim();
      rconOk = true;
    } catch (e) {
      rconError = e.message;
    }
  }
  const log = tail(CONSOLE_LOG, 500);
  const doneLine = log.split('\n').filter((l) => /Done \(\d/.test(l)).pop() || '';
  let mem = '';
  if (alive) {
    const r = captureCommand('tasklist', ['/FI', `PID eq ${info.pid}`, '/FO', 'CSV', '/NH']);
    const m = r.output.match(/"[^"]*","[^"]*","([^"]*)"/);
    if (m) mem = m[1];
  }
  console.log(`STATUS: ${alive && portOpen ? 'running' : alive ? 'starting' : 'stopped'}`);
  console.log(`pid: ${info?.pid ?? '-'} (alive=${alive})`);
  console.log(`address: 127.0.0.1:${SERVER_PORT} (tcp open=${portOpen})`);
  console.log(`rcon: 127.0.0.1:${RCON_PORT} (${rconOk ? 'ok: ' + players : 'unreachable' + (rconError ? ': ' + rconError : '')})`);
  if (info?.startupMs) console.log(`last startup: ${(info.startupMs / 1000).toFixed(1)}s at ${info.readyAt}`);
  if (doneLine) console.log(`ready line: ${doneLine}`);
  if (mem) console.log(`memory (working set): ${mem}`);
  console.log(`console log: ${CONSOLE_LOG}`);
  return alive ? 0 : 1;
}

const [cmd = 'status', ...rest] = process.argv.slice(2);
let code = 0;
if (cmd === 'start') {
  const ti = rest.indexOf('--timeout');
  const timeoutMs = ti >= 0 ? Number(rest[ti + 1]) * 1000 : 420000;
  code = await start({ timeoutMs });
} else if (cmd === 'update-compat') {
  await updateCompat();
} else if (cmd === 'stop') {
  code = await stop();
} else if (cmd === 'status') {
  code = await status();
} else if (cmd === 'logs') {
  const n = Number(rest[0] || 60);
  console.log(tail(CONSOLE_LOG, n));
} else if (cmd === 'rcon') {
  const command = rest.join(' ');
  if (!command) {
    console.error('usage: node server.mjs rcon <command...>');
    code = 2;
  } else {
    try {
      const out = await rconExec(command);
      process.stdout.write(out.endsWith('\n') ? out : out + '\n');
    } catch (e) {
      console.error(`[server] rcon failed: ${e.message}`);
      code = 1;
    }
  }
} else if (cmd === 'wait-ready') {
  const ti = rest.indexOf('--timeout');
  const timeoutMs = ti >= 0 ? Number(rest[ti + 1]) * 1000 : 420000;
  const ready = await waitReady({ timeoutMs });
  if (ready.ok) console.log(`[server] READY (${(ready.elapsedMs / 1000).toFixed(1)}s): ${ready.doneLine}`);
  else console.error(`[server] not ready (${ready.reason})\n${ready.tail}`);
  code = ready.ok ? 0 : 1;
} else {
  console.error('usage: node server.mjs <start|stop|update-compat|status|logs|rcon|wait-ready> ...');
  code = 2;
}
process.exit(code);
