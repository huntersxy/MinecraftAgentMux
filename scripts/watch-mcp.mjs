#!/usr/bin/env node
/**
 * Development supervisor for MinecraftAgentMux.
 *
 * Watches source/configuration files and restarts the HTTP/MCP child after a
 * debounced change. The child is shut down through the normal HTTP lifecycle
 * first, so active sessions get the same cleanup path as `stop-mcp.mjs`.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync, writeFileSync, rmSync, watch } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);

function get(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const host = get('host', process.env.MC_AGENT_HOST || '127.0.0.1');
const port = Number(get('port', process.env.MC_AGENT_PORT || 8767));
const debounceMs = Math.max(100, Number(get('debounce-ms', 500)) || 500);
const healthTimeoutMs = Math.max(5000, Number(get('health-timeout-ms', 30000)) || 30000);
const watchedDirs = ['src', 'config', 'migrations']
  .map((relative) => path.join(ROOT, relative))
  .filter((directory) => existsSync(directory));
const pidFile = path.join(ROOT, 'run', 'pids', 'mcp-watch.json');

let child = null;
let stopping = false;
let restartTimer = null;
let restarting = false;
const watchers = [];

function log(message) {
  process.stdout.write(`[mc-agent:watch] ${message}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function health() {
  try {
    const response = await fetch(`http://${host}:${port}/healthz`, { signal: AbortSignal.timeout(1500) });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function waitForHealth() {
  const deadline = Date.now() + healthTimeoutMs;
  while (Date.now() < deadline) {
    const result = await health();
    if (result?.ok === true) return result;
    await sleep(300);
  }
  throw new Error(`MCP 服务在 ${healthTimeoutMs}ms 内没有通过 /healthz`);
}

function waitForExit(processRef, timeoutMs) {
  if (!processRef || processRef.exitCode !== null || processRef.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      processRef.off('exit', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    processRef.once('exit', onExit);
  });
}

async function stopChild() {
  const processRef = child;
  if (!processRef) return;
  child = null;
  try {
    await fetch(`http://${host}:${port}/api/shutdown`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // The child may already have exited or be between failed startup attempts.
  }
  if (await waitForExit(processRef, 10000)) return;
  try { processRef.kill('SIGTERM'); } catch { /* already gone */ }
  if (await waitForExit(processRef, 3000)) return;
  try { processRef.kill('SIGKILL'); } catch { /* already gone */ }
}

async function startChild() {
  if (stopping) return;
  const childArgs = ['src/index.ts', 'serve', '--host', host, '--port', String(port)];
  child = spawn(process.execPath, childArgs, {
    cwd: ROOT,
    env: { ...process.env, MC_AGENT_HOST: host, MC_AGENT_PORT: String(port) },
    stdio: 'inherit',
    windowsHide: true,
  });
  const processRef = child;
  processRef.once('exit', (code, signal) => {
    if (child === processRef) child = null;
    if (!stopping) log(`服务进程退出 code=${code ?? 'null'} signal=${signal ?? 'none'}`);
  });
  try {
    const status = await waitForHealth();
    if (child === processRef) {
      log(`服务已就绪 pid=${processRef.pid} ${status.name ?? 'minecraft-agent-mux'}:${status.version ?? ''}`);
    }
  } catch (error) {
    await stopChild();
    throw error;
  }
}

async function restart(reason) {
  if (stopping || restarting) return;
  restarting = true;
  try {
    log(`检测到变更（${reason}），重启服务`);
    await stopChild();
    await startChild();
  } catch (error) {
    log(`热更新失败：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    restarting = false;
  }
}

function scheduleRestart(reason) {
  if (stopping) return;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    void restart(reason);
  }, debounceMs);
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  if (restartTimer) clearTimeout(restartTimer);
  for (const watcher of watchers) watcher.close();
  await stopChild();
  try { rmSync(pidFile, { force: true }); } catch { /* best effort */ }
  log(`已停止 (${signal})`);
}

for (const directory of watchedDirs) {
  try {
    watchers.push(watch(directory, { recursive: true }, (_event, filename) => {
      scheduleRestart(filename ? String(filename) : path.basename(directory));
    }));
    log(`监听 ${path.relative(ROOT, directory)}/`);
  } catch (error) {
    log(`无法监听 ${path.relative(ROOT, directory)}/：${error instanceof Error ? error.message : String(error)}`);
  }
}

mkdirSync(path.dirname(pidFile), { recursive: true });
writeFileSync(pidFile, JSON.stringify({ pid: process.pid, childPid: null, host, port, startedAt: new Date().toISOString(), mode: 'watch' }, null, 2));
process.once('SIGINT', () => { void shutdown('SIGINT'); });
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });

try {
  await startChild();
} catch (error) {
  await shutdown('startup failure');
  process.exitCode = 1;
}
