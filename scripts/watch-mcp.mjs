#!/usr/bin/env node
/**
 * Development supervisor for MinecraftAgentMux.
 *
 * Supervises the HTTP/MCP child. The child owns in-process hot reload for
 * request-bound modules, so this supervisor never restarts it for source
 * changes and never tears down an active Minecraft session.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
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
const healthTimeoutMs = Math.max(5000, Number(get('health-timeout-ms', 90000)) || 90000);
const pidFile = path.join(ROOT, 'run', 'pids', 'mcp-watch.json');
const HOT_RESTART_EXIT_CODE = 75;

let child = null;
let stopping = false;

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
  if (await waitForExit(processRef, 5000)) return;
  try { processRef.kill('SIGKILL'); } catch { /* already gone */ }
  await waitForExit(processRef, 3000);
}

const startedAt = new Date().toISOString();
function writeWatchPid(childPid) {
  try {
    mkdirSync(path.dirname(pidFile), { recursive: true });
    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, childPid, host, port, startedAt, mode: 'watch' }, null, 2));
  } catch { /* best effort */ }
}

async function runOneChild() {
  if (stopping) return;
  const childArgs = ['src/index.ts', 'serve', '--host', host, '--port', String(port)];
  const processRef = spawn(process.execPath, childArgs, {
    cwd: ROOT,
    env: { ...process.env, MC_AGENT_HOST: host, MC_AGENT_PORT: String(port), MC_AGENT_SUPERVISED: '1' },
    stdio: 'inherit',
    windowsHide: true,
  });
  child = processRef;
  writeWatchPid(processRef.pid ?? null);
  const exited = new Promise((resolve) => {
    processRef.once('exit', (code, signal) => {
      if (child === processRef) {
        child = null;
        writeWatchPid(null);
      }
      resolve({ code, signal });
    });
  });
  const outcome = await Promise.race([
    exited.then((r) => ({ type: 'exit', ...r })),
    waitForHealth().then(
      (h) => ({ type: 'healthy', h }),
      (error) => ({ type: 'health-timeout', error }),
    ),
  ]);
  if (outcome.type === 'healthy') {
    if (child === processRef) {
      log(`服务已就绪 pid=${processRef.pid} ${outcome.h.name ?? 'minecraft-agent-mux'}:${outcome.h.version ?? ''}`);
    }
    const exitResult = await exited;
    if (!stopping) {
      if (exitResult.code === HOT_RESTART_EXIT_CODE) {
        log('检测到核心/后端文件变更，正在自动重启 MCP 服务并恢复会话…');
      } else {
        log(`服务进程退出 code=${exitResult.code ?? 'null'} signal=${exitResult.signal ?? 'none'}，自动拉起新进程…`);
      }
    }
    return;
  }
  if (outcome.type === 'exit') {
    log(`服务启动阶段退出 code=${outcome.code ?? 'null'} signal=${outcome.signal ?? 'none'}，稍后自动重试…`);
  } else {
    log(`健康检查超时，清理子进程后重试: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`);
    await stopChild();
  }
}

async function supervise() {
  while (!stopping) {
    try {
      await runOneChild();
    } catch (error) {
      log(`子进程监督异常: ${error instanceof Error ? error.message : String(error)}`);
      await stopChild();
    }
    if (stopping) break;
    await sleep(1000);
  }
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  await stopChild();
  try { rmSync(pidFile, { force: true }); } catch { /* best effort */ }
  log(`已停止 (${signal})`);
}

writeWatchPid(null);
process.once('SIGINT', () => { void shutdown('SIGINT'); });
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });

await supervise();

