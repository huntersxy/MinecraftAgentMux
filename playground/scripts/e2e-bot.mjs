#!/usr/bin/env node
/**
 * HISTORICAL (pre-0.2.0 behavior): this playground script expects auto routing to
 * fall back to headlessmc when Mekanism mandatory registry data maps are present.
 * Since minecraftagentmux-compat 0.2.0/0.2.1 those are skipped for OTHER
 * connections, so the live playground server now routes to
 * adapted:minecraftagentmux-compat instead (see test/e2e/live-25565-verify.mjs).
 *
 * Playground bot e2e: drive the REAL minecraft-agent-mux unified MCP server (HTTP :8767)
 * against the playground 10-mod NeoForge 1.21.1 server (127.0.0.1:25565).
 *
 * Expected routing: the SLP carries [minecraftagentmux:adapter=minecraftagentmux-compat], but the
 * vanilla protocol login probe is rejected by NeoForge because Mekanism
 * registers mandatory registry data maps (chemical_attribute_*). The
 * minecraftagentmux-compat mod deliberately does not bypass that safety check, so auto
 * routing falls back to mode=headlessmc (real NeoForge client, headless), with
 * the same 20 mods copied from test/e2e/servers.json clientMods.
 *
 * Evidence: playground/evidence/results/bot-playground.json
 *           playground/evidence/logs/mcp-server-bot.log
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { callTool, listProcesses, summarizeProcesses, waitFor } from '../../test/e2e/lib.mjs';
import { sleep } from '../../src/core/util.js';

const PLAY = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const ROOT = path.resolve(PLAY, '..');
const EVIDENCE = path.join(PLAY, 'evidence');
const RESULTS = path.join(EVIDENCE, 'results');
const LOGS = path.join(EVIDENCE, 'logs');
fs.mkdirSync(RESULTS, { recursive: true });
fs.mkdirSync(LOGS, { recursive: true });

const PORT = 8767;
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_HOST = '127.0.0.1';
const SERVER_PORT = 25565;
const USERNAME = 'AgentBot';
const mcpLog = path.join(LOGS, 'mcp-server-bot.log');

const report = {
  name: 'playground-bot-e2e',
  startedAt: new Date().toISOString(),
  target: `${SERVER_HOST}:${SERVER_PORT}`,
  username: USERNAME,
  mode: 'auto',
  checks: [],
  steps: [],
  calls: [],
  notes: [],
};
function check(name, cond, detail) {
  const ok = !!cond;
  report.checks.push({ name, ok, ...(detail !== undefined ? { detail } : {}) });
  console.log(`  [${ok ? 'ok' : 'FAIL'}] ${name}${detail !== undefined ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 300) : ''}`);
  return ok;
}
function record(name, res, { trim = false } = {}) {
  const entry = { at: new Date().toISOString(), tool: name, ok: res.ok, isError: res.isError, ms: res.ms, payload: res.payload };
  if (trim) entry.payload = summarize(res.payload);
  report.calls.push(entry);
  return entry;
}
function summarize(p) {
  if (!p || typeof p !== 'object') return p;
  const out = { ...p };
  if (out.observedAt) {
    // keep observe/state compact but informative
    if (out.renderedText?.lines?.length > 30) out.renderedText = { ...out.renderedText, lines: out.renderedText.lines.slice(-30), raw: '(trimmed)' };
  }
  return out;
}
function tail(file, n = 30) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-n).join('\n');
  } catch {
    return '';
  }
}

function sampleMemory() {
  const tmp = path.join(RESULTS, `.mem-${process.pid}-${Date.now()}.txt`);
  const fd = fs.openSync(tmp, 'w');
  spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      'Get-Process java,headlessmc-mcp-windows-x64 -ErrorAction SilentlyContinue | ForEach-Object { "$($_.ProcessName)|$($_.Id)|$($_.WorkingSet64)|$($_.PrivateMemorySize64)|$($_.MainWindowTitle)" }',
    ],
    { stdio: ['ignore', fd, fd], windowsHide: true, timeout: 15000 },
  );
  fs.closeSync(fd);
  let text = '';
  try {
    text = fs.readFileSync(tmp, 'utf8');
  } catch {
    /* ignore */
  }
  fs.rmSync(tmp, { force: true });
  const processes = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [name, pid, ws, priv, ...title] = line.split('|');
    processes.push({
      name,
      pid: Number(pid),
      workingSetMB: Math.round(Number(ws) / 1048576),
      privateMB: Math.round(Number(priv) / 1048576),
      window: title.join('|') || null,
    });
  }
  return {
    at: new Date().toISOString(),
    freeGB: Number((os.freemem() / 1e9).toFixed(2)),
    totalGB: Number((os.totalmem() / 1e9).toFixed(2)),
    processes,
  };
}

// 0) server reachable?
const tcp = await new Promise((resolve) => {
  import('node:net').then(({ default: net }) => {
    const s = net.createConnection({ host: SERVER_HOST, port: SERVER_PORT });
    s.setTimeout(2000, () => { s.destroy(); resolve(false); });
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
  });
});
if (!tcp) {
  console.error(`[bot-e2e] playground server ${SERVER_HOST}:${SERVER_PORT} is not reachable; start it with playground/start-server.ps1 first`);
  process.exit(1);
}

// 1) start unified MCP server
let mcpProc = null;
try {
  const h = await fetch(BASE + '/healthz', { signal: AbortSignal.timeout(1200) });
  if (h.ok) {
    console.log('[bot-e2e] an MCP server is already listening on 8767; aborting to avoid mixing sessions');
    process.exit(1);
  }
} catch {
  /* not running */
}
const fd = fs.openSync(mcpLog, 'w');
mcpProc = spawn(process.execPath, ['src/index.js', 'serve', '--port', String(PORT)], {
  cwd: ROOT,
  env: { MC_AGENT_SERVERS_FILE: path.join(ROOT, 'test', 'e2e', 'servers.json'), ...process.env, MC_AGENT_PORT: String(PORT), MC_AGENT_LOG_LEVEL: 'info' },
  stdio: ['ignore', fd, fd],
  windowsHide: true,
});
fs.closeSync(fd);
const healthy = await waitFor(async () => {
  if (mcpProc.exitCode !== null) return null;
  try {
    const r = await fetch(BASE + '/healthz', { signal: AbortSignal.timeout(1500) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}, 25000, 300);
if (!healthy) {
  console.error('[bot-e2e] MCP server failed to start:\n' + tail(mcpLog, 40));
  process.exit(1);
}
console.log(`[bot-e2e] MCP server pid ${mcpProc.pid} healthy on ${BASE}`);
report.mcpServer = { pid: mcpProc.pid, url: BASE + '/mcp', log: mcpLog, health: healthy };

const procsBefore = summarizeProcesses(listProcesses());
report.processesBefore = procsBefore;
report.memoryBefore = sampleMemory();
console.log(`[bot-e2e] processes before: java=${procsBefore.javaCount} headlessmc=${procsBefore.headlessmcCount}`);

const transport = new StreamableHTTPClientTransport(new URL(BASE + '/mcp'));
const client = new Client({ name: 'playground-bot-e2e', version: '1.0.0' });
await client.connect(transport);

let exitCode = 0;
try {
  // tools/list
  const tools = await client.listTools();
  report.tools = tools.tools.map((t) => t.name);
  check('MCP tools/list exposes mc_* tools', tools.tools.length >= 20, `${tools.tools.length} tools`);

  // status idle
  let r = await callTool(client, 'mc_status', {}, { timeoutMs: 30000 });
  record('mc_status', r, { trim: true });
  check('mc_status idle ok', r.ok && r.payload?.session?.connected !== true, { connected: r.payload?.session?.connected });

  // clear routing cache, probe
  r = await callTool(client, 'mc_cache', { clear: true }, { timeoutMs: 30000 });
  record('mc_cache', r, { trim: true });
  r = await callTool(client, 'mc_probe', { hostPort: `${SERVER_HOST}:${SERVER_PORT}` }, { timeoutMs: 120000 });
  record('mc_probe', r, { trim: true });
  const probe = r.payload || {};
  check('probe SLP sees NeoForge 1.21.1 + minecraftagentmux-compat adapter marker', probe.probe?.classification?.adapterMarkers?.includes('minecraftagentmux-compat'), probe.probe?.classification?.adapterMarkers);
  check('probe login rejected by mandatory registry data maps (Mekanism)', /mandatory registry data maps/i.test(probe.probe?.loginProbe?.reason || '') && /mekanism:chemical/i.test(probe.probe?.loginProbe?.reason || ''), probe.probe?.loginProbe?.reason);
  check('auto routing decision = headlessmc (safe compat policy)', probe.mode === 'headlessmc' && probe.backend === 'headlessmc', { mode: probe.mode, backend: probe.backend, reason: probe.decision?.reason });
  check('probe warning mentions advertised minecraftagentmux-compat marker', /minecraftagentmux-compat/.test(probe.decision?.warning || ''), probe.decision?.warning);

  // connect (auto -> headlessmc; may take minutes on first 20-mod headless launch)
  console.log('[bot-e2e] mc_connect (auto -> headlessmc, first launch of 20-mod headless client may take several minutes)...');
  const tConn = Date.now();
  r = await callTool(client, 'mc_connect', { hostPort: `${SERVER_HOST}:${SERVER_PORT}`, username: USERNAME, timeoutMs: 420000 }, { timeoutMs: 700000 });
  record('mc_connect', r, { trim: false });
  report.connectWallMs = Date.now() - tConn;
  const conn = r.payload || {};
  check('mc_connect ok', r.ok, r.ok ? null : r.payload?.error);
  check('connect mode/backend = headlessmc', conn.mode === 'headlessmc' && conn.backend === 'headlessmc', { mode: conn.mode, backend: conn.backend });
  check('connect launched real headless client (processModel.launchesGameClient=true)', conn.processModel?.launchesGameClient === true, conn.processModel);
  check('connect reports connected session in headlessmc mode', conn.connected === true && conn.session?.mode === 'headlessmc', { connected: conn.connected, sessionMode: conn.session?.mode });
  report.connect = {
    mode: conn.mode,
    backend: conn.backend,
    adapter: conn.adapter,
    fromCache: conn.fromCache,
    connectDurationMs: conn.connectDurationMs,
    instance: conn.instance,
    pid: conn.pid,
    profile: conn.profile,
    worldLoaded: conn.worldLoaded,
    launch: conn.launch,
    decisionReason: conn.decision?.reason,
    processModel: conn.processModel,
    capabilities: conn.capabilities,
  };
  const procsAfterConnect = summarizeProcesses(listProcesses());
  report.processesAfterConnect = procsAfterConnect;
  report.memoryAfterConnect = sampleMemory();
  check('headless real client JVM + headlessmc-mcp processes observed', procsAfterConnect.javaCount > procsBefore.javaCount && procsAfterConnect.headlessmcCount >= 1, procsAfterConnect);

  // state
  r = await callTool(client, 'mc_state', {}, { timeoutMs: 30000 });
  record('mc_state', r);
  report.memoryDuringSession = sampleMemory();
  const st = r.payload || {};
  report.state = { position: st.position, rotation: st.rotation, dimension: st.dimension, health: st.health, food: st.food, gameMode: st.gameMode, inWorld: st.inWorld, pid: st.pid };
  check('mc_state in-world with position', r.ok && st.inWorld === true && st.position && typeof st.position.x === 'number', { position: st.position, dimension: st.dimension, health: st.health });

  // observe with rendered text
  r = await callTool(client, 'mc_observe', { includeRender: true, renderMs: 1200, chatLimit: 20 }, { timeoutMs: 60000 });
  record('mc_observe', r, { trim: true });
  const obs = r.payload || {};
  const renderTexts = obs.renderedText?.texts || [];
  report.observe = { renderedLineCount: renderTexts.length, renderedSample: renderTexts.slice(0, 20), screen: obs.screen?.screen ?? null, chatFromRender: obs.chatFromRender };
  check('mc_observe returns state + rendered text', r.ok && renderTexts.length > 0, { renderedLineCount: renderTexts.length });

  // chat (Chinese)
  const cnMsg = '你好，我是 minecraft-agent-mux 陪玩机器人 AgentBot';
  r = await callTool(client, 'mc_chat', { message: cnMsg }, { timeoutMs: 30000 });
  record('mc_chat_zh', r, { trim: true });
  check('mc_chat Chinese message accepted', r.ok && r.payload?.sent === true, r.payload?.error);
  const serverLog = path.join(PLAY, 'server', 'logs', 'latest.log');
  const chatInLog = await waitFor(() => {
    if (!fs.existsSync(serverLog)) return null;
    const text = fs.readFileSync(serverLog, 'utf8');
    return text.includes(`<Offline> ${cnMsg}`) || text.includes(`<${USERNAME}> ${cnMsg}`) ? true : null;
  }, 6000, 250);
  check('server log shows Chinese chat from headless bot (effective offline name "Offline")', !!chatInLog);

  // command chat + compat JSON response
  r = await callTool(client, 'mc_chat', { message: '/mcagent status' }, { timeoutMs: 30000 });
  record('mc_chat_mcagent_status', r, { trim: true });
  check('/mcagent status command accepted', r.ok && r.payload?.asCommand === true);
  await sleep(1500);
  r = await callTool(client, 'mc_observe', { includeRender: true, renderMs: 1500, chatLimit: 30 }, { timeoutMs: 60000 });
  record('mc_observe_after_mcagent', r, { trim: true });
  const texts2 = (r.payload?.renderedText?.texts || []).join('\n');
  const logsRes = await callTool(client, 'mc_logs', { lines: 80 }, { timeoutMs: 30000 });
  record('mc_logs', logsRes, { trim: true });
  const instanceLog = String(logsRes.payload?.instanceLog || '');
  const compatJsonSeen = /\[mcagent:json\]/.test(texts2) || /\[mcagent:json\]/.test(instanceLog) || /minecraftagentmux_compat/.test(texts2);
  report.mcagentCommand = {
    renderedTextsTail: (r.payload?.renderedText?.texts || []).slice(-20),
    instanceLogHasCompatJson: /\[mcagent:json\]/.test(instanceLog),
    renderedHasCompatJson: /\[mcagent:json\]/.test(texts2),
  };
  check('/mcagent status produced [mcagent:json] response visible to bot', compatJsonSeen, report.mcagentCommand);

  // HeadlessMC offline account spawns as "Offline"; the bot landed on a treetop
  // at the BOP world spawn, so first teleport to open ground near spawn (op level 2).
  r = await callTool(client, 'mc_chat', { message: '/tp @s 95.5 76 -45.5' }, { timeoutMs: 30000 });
  record('mc_chat_tp_open_ground', r, { trim: true });
  check('bot self-teleport command accepted (op level 2)', r.ok && r.payload?.asCommand === true);
  await sleep(1500);
  r = await callTool(client, 'mc_state', {}, { timeoutMs: 30000 });
  record('mc_state_after_tp', r);
  const stTp = r.payload || {};
  check('bot teleported to open ground near spawn', r.ok && Math.abs((stTp.position?.x ?? 0) - 95.5) < 1 && Math.abs((stTp.position?.z ?? 0) + 45.5) < 1, stTp.position);

  // move forward on open ground
  const posBefore = stTp.position || st.position;
  r = await callTool(client, 'mc_move', { forward: 1, durationMs: 2000 }, { timeoutMs: 60000 });
  record('mc_move_forward', r, { trim: true });
  const move = r.payload || {};
  const posAfter = move.end || null;
  const movedDistance = Number(move.movedDistance ?? 0);
  report.move = { posBefore, posAfter, movedDistance, horizontalDistance: move.horizontalDistance, keys: move.keys, result: move };
  check('mc_move forward moved the bot (>1 block)', r.ok && movedDistance > 1.0, { movedDistance, posBefore, posAfter });

  // strafe/jump move
  r = await callTool(client, 'mc_move', { strafe: 1, durationMs: 800 }, { timeoutMs: 60000 });
  record('mc_move_strafe', r, { trim: true });
  check('mc_move strafe accepted', r.ok, r.payload?.error);

  // GUI: press E to open inventory, screen, then escape
  r = await callTool(client, 'mc_press_key', { key: 'e' }, { timeoutMs: 30000 });
  record('mc_press_key_e', r, { trim: true });
  check('mc_press_key e accepted', r.ok, r.payload?.error);
  r = await callTool(client, 'mc_screen', {}, { timeoutMs: 30000 });
  record('mc_screen_inventory', r, { trim: true });
  report.inventoryScreen = { screen: r.payload?.screen, class: r.payload?.class, elementCount: r.payload?.elements?.length };
  check('mc_screen returns GUI tree (inventory opened)', r.ok && (r.payload?.elements?.length || 0) > 0, report.inventoryScreen);
  r = await callTool(client, 'mc_press_key', { key: 'escape' }, { timeoutMs: 30000 });
  record('mc_press_key_escape', r, { trim: true });
  check('mc_press_key escape accepted', r.ok);

  // capabilities: interact/look are documented unsupported in headlessmc mode
  r = await callTool(client, 'mc_interact', { action: 'dig_block', x: 0, y: 0, z: 0 }, { timeoutMs: 30000 });
  record('mc_interact_dig_block', r, { trim: true });
  check('mc_interact dig returns structured UNSUPPORTED_BY_MODE (headlessmc limitation)', r.isError && r.payload?.error?.code === 'UNSUPPORTED_BY_MODE', { code: r.payload?.error?.code, message: r.payload?.error?.message });
  r = await callTool(client, 'mc_look', { yaw: 90, pitch: 10 }, { timeoutMs: 30000 });
  record('mc_look', r, { trim: true });
  check('mc_look returns structured UNSUPPORTED_BY_MODE (headlessmc limitation)', r.isError && r.payload?.error?.code === 'UNSUPPORTED_BY_MODE', { code: r.payload?.error?.code });
  r = await callTool(client, 'mc_screenshot', { save: false }, { timeoutMs: 30000 });
  record('mc_screenshot', r, { trim: true });
  check('mc_screenshot returns structured UNSUPPORTED_BY_MODE (headless mode renders nothing)', r.isError && r.payload?.error?.code === 'UNSUPPORTED_BY_MODE', { code: r.payload?.error?.code });

  // disconnect
  r = await callTool(client, 'mc_disconnect', {}, { timeoutMs: 120000 });
  record('mc_disconnect', r, { trim: true });
  check('mc_disconnect ok', r.ok, r.payload?.error);
  let procsAfterDisconnect = summarizeProcesses(listProcesses());
  for (let i = 0; i < 20; i++) {
    if (procsAfterDisconnect.javaCount === procsBefore.javaCount && procsAfterDisconnect.headlessmcCount === 0) break;
    await sleep(1000);
    procsAfterDisconnect = summarizeProcesses(listProcesses());
  }
  report.processesAfterDisconnect = procsAfterDisconnect;
  report.memoryAfterDisconnect = sampleMemory();
  const clientJvmGone = procsAfterDisconnect.javaCount === procsBefore.javaCount && procsAfterDisconnect.headlessmcCount === 0;
  check('headless client JVM + headlessmc-mcp exited after disconnect', clientJvmGone, procsAfterDisconnect);

  const serverLogAfter = fs.readFileSync(serverLog, 'utf8');
  report.botEffectiveName = 'Offline';
  report.botEffectiveNameNote = 'HeadlessMC launch_client with offline=true uses its fixed offline account "Offline"; mc_connect username=AgentBot is reported by minecraft-agent-mux, but the real headless client joins as Offline.';
  report.serverLogExcerpt = serverLogAfter.split(/\r?\n/).filter((l) => /Offline|mcagent:json|<Offline>/.test(l)).slice(-25);
  check('server log shows headless bot joined and left', /Offline joined the game/.test(serverLogAfter) && /Offline left the game/.test(serverLogAfter));
} catch (e) {
  report.fatal = { message: e?.message || String(e), stack: e?.stack };
  check('e2e completed without fatal error', false, e?.message || String(e));
  exitCode = 1;
} finally {
  try {
    await client.close();
  } catch {}
  try {
    await fetch(BASE + '/api/shutdown', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(3000) });
  } catch {}
  await waitFor(() => mcpProc.exitCode !== null, 8000, 250);
  if (mcpProc.exitCode === null) {
    try {
      process.kill(mcpProc.pid, 'SIGKILL');
    } catch {}
  }
  report.finishedAt = new Date().toISOString();
  report.summary = {
    total: report.checks.length,
    passed: report.checks.filter((c) => c.ok).length,
    failed: report.checks.filter((c) => !c.ok).length,
    failedNames: report.checks.filter((c) => !c.ok).map((c) => c.name),
  };
  const out = path.join(RESULTS, 'bot-playground.json');
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`\n[bot-e2e] report: ${out} (${report.summary.passed}/${report.summary.total} checks passed)`);
  if (report.summary.failed) exitCode = 1;
}
process.exit(exitCode);
