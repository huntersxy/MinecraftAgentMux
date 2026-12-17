#!/usr/bin/env node
/** Stop the background minecraft-agent-mux MCP HTTP server and verify its port is released. */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const get = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const pidFile = path.join(ROOT, 'run', 'pids', 'mcp-server.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const info = existsSync(pidFile) ? JSON.parse(readFileSync(pidFile, 'utf8')) : null;
const port = Number(get('port', info?.port || process.env.MC_AGENT_PORT || 8767));
const host = get('host', info?.host || '127.0.0.1');

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}
function portOpen(p) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port: p });
    const done = (v) => {
      try {
        s.destroy();
      } catch {}
      resolve(v);
    };
    s.setTimeout(800, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

let graceful = false;
try {
  const r = await fetch(`http://${host}:${port}/api/shutdown`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(3000) });
  graceful = r.ok;
} catch {
  /* server not reachable */
}
let exited = false;
if (info?.pid) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && alive(info.pid)) await sleep(300);
  exited = !alive(info.pid);
  if (!exited) {
    try {
      process.kill(info.pid);
    } catch {}
    const d2 = Date.now() + 5000;
    while (Date.now() < d2 && alive(info.pid)) await sleep(200);
    exited = !alive(info.pid);
  }
}
if (info?.pid) {
  try {
    rmSync(pidFile, { force: true });
  } catch {}
}
const portClosed = !(await portOpen(port));
const result = { ok: portClosed && (!info?.pid || exited), gracefulShutdownAccepted: graceful, pid: info?.pid ?? null, exited, port, portClosed };
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
