/**
 * stdio transport smoke test: spawn `node src/legacy/index.js mcp --stdio` through the
 * official MCP SDK StdioClientTransport, discover tools, probe + connect to the
 * local vanilla server with Mineflayer, read state, chat, disconnect.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Recorder, waitForLog, ROOT, testEnv } from './lib.mjs';
import path from 'node:path';
import { sleep } from '../../src/legacy/core/util.js';

const rec = new Recorder('e2e-stdio-smoke');
const serverLog = path.join(ROOT, 'run', 'logs', 'vanilla-server.log');
const TARGET = '127.0.0.1:25570';
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['src/legacy/index.js', 'mcp', '--stdio'],
  cwd: ROOT,
  env: testEnv,
  stderr: 'pipe',
});
let stderrBuf = '';
transport.stderr?.on('data', (d) => {
  stderrBuf += d.toString();
});
const client = new Client({ name: 'minecraft-agent-mux-e2e-stdio', version: '1.0.0' });
const call = async (name, args = {}) => {
  const t0 = Date.now();
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 });
  const text = (res.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  let payload = res.structuredContent;
  if (payload === undefined) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { rawText: text };
    }
  }
  return { ok: !res.isError, isError: !!res.isError, payload, ms: Date.now() - t0 };
};
try {
  console.log('== stdio smoke ==');
  await client.connect(transport);
  rec.check('stdio initialize succeeded (MCP server self-reports name minecraft-agent-mux)', client.getServerVersion()?.name === 'minecraft-agent-mux', client.getServerVersion());
  const tools = await client.listTools();
  const names = tools.tools.map((t) => t.name);
  rec.step('tools/list (stdio)', { count: names.length, names });
  rec.check('stdio tools/list exposes the unified tool set (>= 20)', names.length >= 20 && names.includes('mc_connect') && names.includes('mc_status'), { count: names.length });
  const st0 = await call('mc_status', {});
  rec.check('stdio mc_status idle', st0.ok && st0.payload.connected === false, st0.payload.connected);
  const probe = await call('mc_probe', { hostPort: TARGET });
  rec.check('stdio mc_probe auto -> mineflayer', probe.ok && probe.payload.decision.mode === 'mineflayer', probe.payload.decision?.reason);
  const conn = await call('mc_connect', { hostPort: TARGET, username: 'StdioBot' });
  rec.step('stdio mc_connect', { mode: conn.payload.mode, backend: conn.payload.backend, adapter: conn.payload.adapter, fromCache: conn.payload.fromCache, processModel: conn.payload.processModel, decision: conn.payload.decision?.reason });
  rec.check('stdio mc_connect auto -> mineflayer, launchesGameClient=false', conn.ok && conn.payload.mode === 'mineflayer' && conn.payload.backend === 'mineflayer' && conn.payload.processModel?.launchesGameClient === false, conn.payload.error || conn.payload.mode);
  rec.check('vanilla server log shows StdioBot joined the game', !!(await waitForLog(serverLog, /StdioBot.*joined the game/, 6000)));
  const state = await call('mc_state', {});
  rec.check('stdio mc_state inWorld as StdioBot', state.ok && state.payload.inWorld === true && state.payload.username === 'StdioBot' && typeof state.payload.position?.x === 'number', { pos: state.payload.position, username: state.payload.username });
  const obs = await call('mc_observe', { radius: 4, chatLimit: 3 });
  rec.check('stdio mc_observe returns state + blocks + entities + inventory + chat', obs.ok && obs.payload.state?.inWorld === true && obs.payload.nearbyBlocks?.nonAir > 0 && obs.payload.inventory && Array.isArray(obs.payload.chat), { nonAir: obs.payload.nearbyBlocks?.nonAir });
  const chat = await call('mc_chat', { message: 'hello from stdio transport' });
  rec.check('stdio mc_chat works and reaches server log', chat.ok && !!(await waitForLog(serverLog, /<StdioBot> hello from stdio transport/, 6000)));
  const disc = await call('mc_disconnect', {});
  rec.check('stdio mc_disconnect ok', disc.ok && disc.payload.disconnected === true);
  rec.check('vanilla server log shows StdioBot left the game', !!(await waitForLog(serverLog, /StdioBot left the game/, 6000)));
  rec.save({ stderrTail: stderrBuf.split(/\r?\n/).slice(-25) });
} catch (e) {
  rec.check('stdio scenario completed without exception', false, e?.stack || String(e));
  rec.save({ error: e?.stack || String(e), stderrTail: stderrBuf.split(/\r?\n/).slice(-30) });
  process.exitCode = 1;
} finally {
  try {
    await client.close();
  } catch {}
}
await sleep(300);
process.exit(process.exitCode || 0);
