#!/usr/bin/env node
// Start both local services with one ephemeral Lua credential. A running
// service cannot inherit this environment, so never mix old and new instances.
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { fileURLToPath } from 'node:url';

const player = process.argv[2];
if (!/^[a-zA-Z0-9_]{1,16}$/.test(player || '')) throw Error('Expected Minecraft username');
const cwd = fileURLToPath(new URL('../../', import.meta.url));
for (const port of [25565, 25595, 8767]) {
  await new Promise((resolve, reject) => {
    const socket = createConnection(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      reject(Error('Local port already occupied: ' + port));
    });
    socket.once('error', e => e.code === 'ECONNREFUSED' ? resolve() : reject(e));
  });
}
const env = { ...process.env, MC_AGENT_LUA_PLAYER: player, MC_AGENT_LUA_TOKEN: randomBytes(32).toString('hex'),
  MC_AGENT_PORT: '8767', MC_AGENT_LUA_PORT: '25595' };
for (const file of ['playground/scripts/server.mjs', 'scripts/start-mcp.mjs']) {
  const child = spawnSync(process.execPath, [file, 'start'], { cwd, env, windowsHide: true, stdio: 'inherit' });
  if (child.status !== 0) throw child.error || Error(file + ' failed to start');
}
const health = await (await fetch('http://127.0.0.1:25595/health', { redirect: 'error', signal: AbortSignal.timeout(3000) })).json();
if (!health.registry?.luaEnabled) throw Error('Lua unavailable. Check mod version and HTTP port.');
console.log('[playground] Lua enabled for ' + player);
