#!/usr/bin/env node
/** Start the unified minecraft-agent-mux MCP HTTP server in the background (project-owned). */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const get = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const port = Number(get('port', process.env.MC_AGENT_PORT || 8767));
const host = get('host', process.env.MC_AGENT_HOST || '127.0.0.1');
const PIDS = path.join(ROOT, 'run', 'pids');
const LOGS = path.join(ROOT, 'run', 'logs');
const pidFile = path.join(PIDS, 'mcp-server.json');
const logFile = path.join(LOGS, 'mcp-server.log');
mkdirSync(PIDS, { recursive: true });
mkdirSync(LOGS, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function healthy() {
  try {
    const r = await fetch(`http://${host}:${port}/healthz`, { signal: AbortSignal.timeout(1500) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

const existing = existsSync(pidFile) ? JSON.parse(readFileSync(pidFile, 'utf8').replace(/^\uFEFF/, '')) : null;
if (existing?.pid) {
  try {
    process.kill(existing.pid, 0);
    const h = await healthy();
    if (h) {
      console.log(JSON.stringify({ ok: true, alreadyRunning: true, pid: existing.pid, port, url: `http://${host}:${port}/mcp`, healthz: h }, null, 2));
      process.exit(0);
    }
  } catch {
    /* stale */
  }
}

const fd = openSync(logFile, 'w');
const child = spawn(process.execPath, ['src/index.ts', 'serve', '--port', String(port), '--host', host], {
  cwd: ROOT,
  env: { ...process.env, MC_AGENT_HOST: host, MC_AGENT_PORT: String(port) },
  detached: true,
  windowsHide: true,
  stdio: ['ignore', fd, fd],
});
closeSync(fd);
child.unref();
const info = { pid: child.pid, port, host, url: `http://${host}:${port}/mcp`, healthzUrl: `http://${host}:${port}/healthz`, startedAt: new Date().toISOString(), log: logFile };
writeFileSync(pidFile, JSON.stringify(info, null, 2));

const deadline = Date.now() + 25000;
let h = null;
while (Date.now() < deadline) {
  await sleep(300);
  h = await healthy();
  if (h) break;
}
if (!h) {
  console.error(`minecraft-agent-mux MCP server did not become healthy on port ${port}. Log tail:\n` + (() => { try { return readFileSync(logFile, 'utf8').split(/\r?\n/).slice(-25).join('\n'); } catch { return ''; } })());
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, ...info, health: h }, null, 2));
