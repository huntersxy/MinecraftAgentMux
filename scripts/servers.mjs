#!/usr/bin/env node
/**
 * Local test-server lifecycle helper (minecraft-agent-mux deliverable script).
 *
 *   node scripts/servers.mjs start <vanilla|neoforge-unpatched|neoforge-patched|neoforge-mcagent|marker-proxy|all>
 *   node scripts/servers.mjs stop  <name|all>
 *   node scripts/servers.mjs status
 *   node scripts/servers.mjs logs  <name> [lines]
 *
 * Servers live under servers/ inside this project and use dedicated offline
 * ports 25570-25574 (never 25565 / 8765 / 8766). All state (PIDs, logs) stays
 * in run/. Nothing outside D:\CODE\mc-agent is modified.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from '../src/core/util.js';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const RUN = path.join(ROOT, 'run');
const LOGS = path.join(RUN, 'logs');
const PIDS = path.join(RUN, 'pids');
const JAVA = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java') : 'java';
const NODE = process.execPath;

const DEFS = {
  vanilla: {
    port: 25570,
    cwd: path.join(ROOT, 'servers', 'vanilla'),
    command: JAVA,
    args: ['-Xms256M', '-Xmx768M', '-jar', 'server.jar', 'nogui'],
    log: path.join(LOGS, 'vanilla-server.log'),
    ready: /Done \(\d/,
    description: 'vanilla 1.21.1 offline server (25570)',
  },
  'neoforge-unpatched': {
    port: 25571,
    cwd: path.join(ROOT, 'servers', 'neoforge-1.21.1'),
    command: JAVA,
    args: ['@user_jvm_args.txt', '@libraries/net/neoforged/neoforge/21.1.248/win_args.txt', 'nogui'],
    log: path.join(LOGS, 'neoforge-unpatched-server.log'),
    ready: /Done \(\d/,
    description: 'NeoForge 21.1.248 + required-payload mod (rollinggate-required.jar) offline server (25571)',
  },
  'neoforge-patched': {
    port: 25572,
    cwd: path.join(ROOT, 'servers', 'neoforge-1.21.1-patched'),
    command: JAVA,
    args: ['@user_jvm_args.txt', '@libraries/net/neoforged/neoforge/21.1.248/win_args.txt', 'nogui'],
    log: path.join(LOGS, 'neoforge-patched-server.log'),
    ready: /Done \(\d/,
    description: 'NeoForge 21.1.248 + rollinggate-required + azalea-bridge 2.5.0 coremod offline server (25572)',
  },
  'neoforge-mcagent': {
    port: 25574,
    cwd: path.join(ROOT, 'servers', 'neoforge-1.21.1-mcagent'),
    command: JAVA,
    args: ['@user_jvm_args.txt', '@libraries/net/neoforged/neoforge/21.1.248/win_args.txt', 'nogui'],
    log: path.join(LOGS, 'neoforge-mcagent-server.log'),
    ready: /Done \(\d/,
    description: 'NeoForge 21.1.248 + rollinggate-required + minecraftagentmux-compat + mcagent-testmod offline server (25574)',
  },
  'marker-proxy': {
    port: 25573,
    cwd: ROOT,
    command: NODE,
    args: ['test/e2e/marker-proxy.mjs', '--listen', '25573', '--target', '25572', '--adapter', 'azalea-bridge'],
    log: path.join(LOGS, 'marker-proxy.log'),
    ready: /listening on/,
    description: 'test TCP proxy 25573 -> 25572 injecting [minecraftagentmux:adapter=azalea-bridge] into SLP responses',
  },
};

function ensureDirs() {
  for (const d of [RUN, LOGS, PIDS]) mkdirSync(d, { recursive: true });
}

function pidFile(name) {
  return path.join(PIDS, `${name}.json`);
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

function readPid(name) {
  try {
    return JSON.parse(readFileSync(pidFile(name), 'utf8'));
  } catch {
    return null;
  }
}

function tail(file, n = 30) {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).slice(-n).join('\n');
  } catch {
    return '';
  }
}

async function start(name, { timeoutMs = 120000, force = false } = {}) {
  ensureDirs();
  const def = DEFS[name];
  if (!def) throw new Error(`unknown server "${name}". Known: ${Object.keys(DEFS).join(', ')}`);
  if (!existsSync(def.cwd)) throw new Error(`server directory missing: ${def.cwd}`);
  const existing = readPid(name);
  if (existing && isAlive(existing.pid)) {
    if (!force) {
      console.log(`[servers] ${name} already running (pid ${existing.pid}, port ${def.port})`);
      return existing;
    }
    await stop(name);
  }
  const fd = openSync(def.log, 'w');
  const child = spawn(def.command, def.args, { cwd: def.cwd, detached: true, windowsHide: true, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  child.unref();
  const info = { name, pid: child.pid, port: def.port, startedAt: new Date().toISOString(), log: def.log, description: def.description };
  writeFileSync(pidFile(name), JSON.stringify(info, null, 2));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(400);
    if (!isAlive(child.pid)) {
      throw new Error(`${name} exited before becoming ready. Log tail:\n${tail(def.log, 30)}`);
    }
    try {
      const log = readFileSync(def.log, 'utf8');
      if (def.ready.test(log)) {
        console.log(`[servers] started ${name} (pid ${child.pid}, port ${def.port})`);
        return info;
      }
    } catch {
      /* log not readable yet */
    }
  }
  throw new Error(`${name} did not become ready within ${timeoutMs}ms. Log tail:\n${tail(def.log, 30)}`);
}

async function stop(name) {
  ensureDirs();
  const info = readPid(name);
  if (!info) {
    console.log(`[servers] ${name} not running (no pid file)`);
    return { name, stopped: false };
  }
  let killed = false;
  if (isAlive(info.pid)) {
    try {
      process.kill(info.pid);
      killed = true;
    } catch (e) {
      console.warn(`[servers] kill ${name} pid ${info.pid}: ${e.message}`);
    }
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && isAlive(info.pid)) await sleep(250);
    if (isAlive(info.pid)) {
      try {
        process.kill(info.pid, 'SIGKILL');
      } catch {}
      await sleep(500);
    }
  }
  try {
    rmSync(pidFile(name), { force: true });
  } catch {}
  console.log(`[servers] stopped ${name} (pid ${info.pid}${killed ? '' : ' (already exited)'})`);
  return { name, stopped: true, pid: info.pid };
}

function status() {
  ensureDirs();
  const out = [];
  for (const name of Object.keys(DEFS)) {
    const info = readPid(name);
    const alive = info ? isAlive(info.pid) : false;
    out.push({ name, port: DEFS[name].port, pid: info?.pid ?? null, running: alive, startedAt: info?.startedAt ?? null, log: DEFS[name].log, description: DEFS[name].description, lastLogLine: tail(DEFS[name].log, 1) });
  }
  return out;
}

async function main() {
  const [cmd, name, extra] = process.argv.slice(2);
  if (cmd === 'start') {
    const names = name === 'all' || !name ? Object.keys(DEFS) : [name];
    for (const n of names) await start(n);
  } else if (cmd === 'stop') {
    const names = name === 'all' || !name ? Object.keys(DEFS) : [name];
    for (const n of names) await stop(n);
  } else if (cmd === 'restart') {
    await stop(name);
    await sleep(1000);
    await start(name);
  } else if (cmd === 'status') {
    const st = status();
    for (const s of st) console.log(`${s.running ? 'RUNNING' : 'stopped'}  ${s.name.padEnd(20)} port ${s.port}  pid ${s.pid ?? '-'}  ${s.description}`);
  } else if (cmd === 'logs') {
    const def = DEFS[name];
    if (!def) throw new Error(`unknown server "${name}"`);
    const n = Number(extra) || 30;
    console.log(tail(def.log, n));
  } else {
    console.log('Usage: node scripts/servers.mjs start|stop|restart <vanilla|neoforge-unpatched|neoforge-patched|neoforge-mcagent|marker-proxy|all> | status | logs <name> [lines]');
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('[servers] ERROR', e.message);
  process.exit(1);
});
